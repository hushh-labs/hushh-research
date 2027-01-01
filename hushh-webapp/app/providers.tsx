"use client";

import { useInterfaceRevision } from "@/lib/capacitor/native-interface-revision";
import { LiveActivityBridge } from "@/components/profile/live-activity-bridge";

/**
 * Unified Client Providers
 *
 * Wraps all client-side providers in a single "use client" boundary
 * to ensure proper hydration and avoid server/client mismatch issues.
 *
 * Uses StepProgressProvider for step-based loading progress tracking.
 * Pages register their loading steps and the progress bar shows real progress.
 *
 * CacheProvider enables data sharing across page navigations to reduce API calls.
 */

import {
  CSSProperties,
  Fragment,
  memo,
  ReactNode,
  startTransition,
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { AuthProvider } from "@/lib/firebase";
import { useReferralPresence } from "@/lib/referral/use-referral-presence";
import { reconcileRuntimeEnvironmentBoundary } from "@/lib/runtime/environment-boundary";
import { ContactInvitationSessionProvider } from "@/components/connections/contact-invitation-session-provider";
import { AzureReturnBootRecovery } from "@/components/connections/azure-return-boot-recovery";

import { InitialContactsBridge } from "@/components/onboarding/initial-contacts-bridge";
import { ReceiptDeviceSyncBridge } from "@/lib/mail/receipt-device-sync-bridge";
import { MailFollowupsVaultBridge } from "@/lib/mail/mail-followups-vault-bridge";
import { FeedForYouWarmup } from "@/components/feed/feed-for-you-warmup";
import { VaultProvider, useVault } from "@/lib/vault/vault-context";
import { PrivateMailSessionProvider } from "@/lib/mail/private-mail-session";
import { DirectCallingProvider } from "@/components/direct-messages/direct-calling-provider";
import { customNativePresentationEnabled } from "@/lib/capacitor/native-presentation-policy";
import { installNativeCalloutGuard } from "@/lib/capacitor/native-callout-guard";
import { stripTransientOverlaySearchString } from "@/lib/navigation/route-query-without-overlays";
import {
  RetainedPrimaryTabDeck,
  resolveRetainedDeckAdmission,
  resolveRetainedPrimaryTabSlot,
  type PrimaryRetainedTabSlot,
} from "@/components/app-ui/retained-primary-tab-deck";
import { StepProgressProvider } from "@/lib/progress/step-progress-context";
import { StepProgressBar } from "@/components/app-ui/step-progress-bar";
import { CacheProvider } from "@/lib/cache/cache-context";
import {
  createRootShellMirror,
  type RootShellMirror,
} from "@/lib/navigation/root-shell-mirror";
import { NATIVE_DEEP_LINK_NAVIGATION_EVENT, useDeepLinkReturn } from "@/lib/navigation/use-deep-link-return";
import { useAndroidBack } from "@/lib/navigation/android-back";
import { ConsentNotificationProvider } from "@/components/consent/notification-provider";
import { AuthenticatedFeedStream } from "@/components/feed/authenticated-feed-stream";
import { OneNotificationPermissionDialog } from "@/components/feed/feed-push-prompt";
import { GlobalVoiceActionHandlers } from "@/components/agent/global-voice-action-handlers";
import { ProfileIdentityVoiceRefresh } from "@/components/profile/profile-identity-voice-refresh";
import { GlobalConsentActionHandlers } from "@/components/agent/global-consent-action-handlers";
import { GlobalCareerActionHandlers } from "@/components/agent/global-career-action-handlers";
import { AccountLifecycleStepBridge } from "@/components/profile/account-lifecycle-step-bridge";
import { NativePrivateGoogleConnectorHandoff } from '@/components/connections/native-private-google-connector-handoff';
import { ConsentSheetProvider } from "@/components/consent/consent-sheet-controller";
import { resolveTopShellRouteProfile } from "@/components/app-ui/top-shell-metrics";
import { resolveAppRouteLayout } from "@/lib/navigation/app-route-layout";
import { AppTopShell } from "@/components/app-ui/top-app-bar";
import { NativeWorkspaceSeat } from "@/components/app-ui/native-workspace-seat";
import { AppEdgeBackGesture } from "@/components/app-ui/app-edge-back-gesture";
import { PreviousPageKeeper } from "@/components/app-ui/previous-page-keeper";
import { AppProfileEdgeGesture } from "@/components/app-ui/app-profile-edge-gesture";
import { ProfilePane } from "@/components/app-ui/profile-pane";
import { PersonProfilePreview } from "@/components/connections/person-profile-preview";
import { appHaptic } from "@/lib/capacitor/app-haptics";
import { RiaAwareTopShellRouteSwipe } from "@/components/ria/layout/ria-aware-route-swipe";
import { AgentRuntimeStateProvider } from "@/lib/agent/agent-runtime-context";
import { SiriOneVoiceHandoff } from "@/components/agent/siri-one-voice-handoff";
import { SiriOneRequestHandoff } from "@/components/agent/siri-one-request-handoff";
import { SiriOneActionHandoff } from "@/components/agent/siri-one-action-handoff";
import { SiriOneEntityIndexPublisher } from "@/components/agent/siri-one-entity-index-publisher";
import { AgentVoiceEdgeGlow } from "@/components/agent/agent-voice-edge-glow";
import { OneLocationInteractionSurfaceProvider } from "@/components/one-location/onboarding/location-onboarding-interaction-surface";
import { FoundationPublicAmbient } from "@/components/app-ui/foundation-public-ambient";
import { AgentOwnerGate } from "@/components/agent/agent-owner-gate";
import { OneVoiceReadinessProvider } from "@/lib/one-voice/readiness";
import { AppBottomShell } from "@/components/app-ui/app-bottom-shell";
import {
  isProductionProfileLegalSubsurface,
  isProductionVoiceBarSuppressedRoute,
} from "@/lib/agent/production-visitor-posture";
import { AgentDockProvider } from "@/components/agent/agent-dock";
import { AmbientChromeController } from "@/components/app-ui/ambient-chrome-mask";
import { resolveRiaRouteTabSet } from "@/lib/navigation/top-shell-tabs";
import { TopBarExtensionScope } from "@/components/app-ui/top-bar-route-extension";
import { Toaster } from "@/components/ui/sonner";
import { CalendarReminderHost } from "@/components/calendar/calendar-reminder-host";
import { StatusBarManager } from "@/components/status-bar-manager";
import { KeyboardInsetManager } from "@/components/keyboard-inset-manager";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import {
  beginRouteTransition,
  useRouteTransition,
} from "@hushh/morphy/ui/hooks/use-route-transition";
import { WorldModelProvider } from "@/components/profile/world-model-provider";
import { PostAuthOnboardingSyncBridge } from "@/components/onboarding/PostAuthOnboardingSyncBridge";
import { FinanceSharePublisher } from "@/components/finance/sharing/finance-share-publisher";
import { WalletProfileBootstrap } from "@/components/wallet-card/wallet-profile-bootstrap";
import { OnboardingJourneyGuard } from "@/components/onboarding/onboarding-journey-guard";
import { useScrollReset } from "@/lib/navigation/use-scroll-reset";
import { Capacitor } from "@capacitor/core";
import { useNativeNavigationInstalled, useNativeNavigationScrollFollowing } from "@/lib/capacitor/native-navigation";
import { ObservabilityRouteObserver } from "@/components/observability/route-observer";
import { AttributionLifecycleBridge } from "@/components/referral/attribution-lifecycle-bridge";
import { touchSubagentFromPathname } from "@/lib/observability/subagent-email-touch-client";
import {
  useKaiBottomChromeProgressCssVar,
  useRevealBottomChromeOnNavigation,
} from "@/lib/navigation/finance-bottom-chrome-visibility";
import { localPageOf } from "@/lib/desktop/local-pages";
import { isDesktopRuntime } from "@/lib/desktop/runtime";
import { useLocalWorkspaceActive } from "@/lib/desktop/use-local-workspace";
import { getKaiChromeState } from "@/lib/navigation/finance-chrome-state";
import { recordDestinationEntry } from "@/lib/navigation/section-back-origin";
import { useWebHistoryBack } from "@/lib/navigation/web-history-back";
import { isFocusedConnectCircleTask } from "@/lib/navigation/connect-routes";
import { isFocusedLocationBottomTask, isFocusedLocationMapRoute } from "@/lib/navigation/location-routes";
import {
  ROUTES,
  isFoundationPublicRoute,
  isOneSetupSurfaceRoute,
  isPublicEditorialOrLegalRoute,
  isPublicRoute,
  isRiaRoute,
  normalizeStaticExportPathname,
} from "@/lib/navigation/routes";
import { useAuth } from "@/hooks/use-auth";
import { LocationBusAccountBridge } from "@/components/one-location/location-bus-account-bridge";
import { PersonaProvider } from "@/lib/persona/persona-context";
import {
  resolveSignedInShellContentOffset,
  resolveTopShellGeometryStyle,
} from "@/components/app-ui/signed-in-shell-content-offset";
import { NativeTestRouter } from "@/components/app-ui/native-test-router";
import { RiaSurfaceScopeSync } from "@/components/ria/ria-surface-scope-sync";
import { NativeTestBootstrap } from "@/components/app-ui/native-test-bootstrap";
import { NativeFeedbackToaster } from "@/components/app-ui/native-feedback-toaster";
import { NativeTestRouteStatus } from "@/components/app-ui/native-test-route-status";
import { InteractionRuntime } from "@/components/app-ui/interaction-runtime";
import { AgentAppNotifiers } from "@/components/agent/agent-app-notifiers";
import { RenderPerfProbe } from "@/components/app-ui/render-perf-probe";
import { RenderPerfProfiler } from "@/components/app-ui/render-perf-profiler";
import { BootRouteCommitted } from "@/components/app-ui/boot-surface";
import {
  acknowledgeInternalAppNavigation,
  consumePendingInternalAppNavigation,
  INTERNAL_APP_NAVIGATION_REQUEST_EVENT,
  type InternalAppNavigationRequest,
} from "@/lib/utils/browser-navigation";
import {
  PROFILE_PANE_OPEN_EVENT,
  PROFILE_PANE_ROOT_LOCATION,
  type ProfilePaneOpenDetail,
  type ProfilePaneLocation,
  openProfilePane,
  clearProfilePaneQuery,
  closeProfilePane,
  resolveProfilePaneUrlState,
} from "@/lib/navigation/profile-pane";
import {
  SIDE_PANE_CLOSE_EVENT,
  type SidePaneCloseDetail,
  requestOtherSidePanesClose,
} from "@/components/app-ui/side-pane-surface";

interface ProvidersProps {
  children: ReactNode;
  enableRetainedPrimaryTabs?: boolean;
}

const ProvidersRootNavigationEffects = memo(
  function ProvidersRootNavigationEffects() {
    useDeepLinkReturn();
    useAndroidBack();
    return null;
  },
);

const MemoizedRouteContent = memo(function MemoizedRouteContent({
  children,
}: ProvidersProps) {
  return <>{children}</>;
});

function readCustomVar(style: CSSProperties, key: string): string {
  const value = (style as Record<string, string | number | undefined>)[key];
  return value === undefined || value === null ? "" : String(value).trim();
}

const AppDomainProviders = memo(function AppDomainProviders({
  children,
}: ProvidersProps) {
  return (
    <>
      <RiaSurfaceScopeSync />
      <DirectCallingProvider>
        {/* Mail's mailbox check lives above every route, as it did before the tab deck:
            the Mail screens, the receipt sync and the header all read it. Without it
            every owner is shown the shared layout. */}
        <PrivateMailSessionProvider>
          <OneLocationInteractionSurfaceProvider>
            <AgentRuntimeStateProvider>
              <OneVoiceReadinessProvider>
                <AgentOwnerGate>
                  <AgentDockProvider>
                    <SiriOneVoiceHandoff />
                    <SiriOneRequestHandoff />
                    <SiriOneActionHandoff />
                    <SiriOneEntityIndexPublisher />
                    {/* Proof for the boot surface that the route tree has
                        committed: after it, an empty set of guard claims means
                        there is nothing left to wait for. */}
                    <BootRouteCommitted />
                    <NativeTestRouter />
                    <NativeTestBootstrap />
                    <NativeTestRouteStatus />
                    <InteractionRuntime />
                    {/* One turns outlive the screen that started them: reattach,
                        and say "One replied" when the person is elsewhere. */}
                    {/* A request sent from chat continues once it is answered. */}
                    <AgentAppNotifiers />
                    <RenderPerfProbe />
                    <FoundationPublicAmbient />
                    <PersonProfilePreview />
                    {/* This bridge owns one post-unlock reconciliation for the whole
                        app. Keeping it outside the route Suspense boundary prevents
                        fallback/resolved remounts from launching the same sync twice. */}
                    <PostAuthOnboardingSyncBridge />
                    <FinanceSharePublisher />
                    <InitialContactsBridge />
                    <ReceiptDeviceSyncBridge />
                    <MailFollowupsVaultBridge />
                    {/* Feed page of memory.md and today's For you cards, once per unlock. */}
                    <FeedForYouWarmup />
                    <WalletProfileBootstrap />
                    <LocationBusAccountBridge />
                    {children}
                  </AgentDockProvider>
                </AgentOwnerGate>
              </OneVoiceReadinessProvider>
              {/*
                Inside VaultProvider, not beside GlobalVoiceActionHandlers.
                Signing out needs only the session, so that one sits above the
                vault. Asking someone for information needs the vault key to mint
                the connector the request is encrypted to, so mounting it in the
                same place threw "useVault must be used within a VaultProvider"
                and took the whole app down with it.
              */}
              <GlobalConsentActionHandlers />
              {/* hussh careers from chat: needs the vault for the saved resume. */}
              <GlobalCareerActionHandlers />
              {/* A voice-armed account reset or deletion runs its device half
                  here: it needs the vault-owner token this provider holds and
                  must work from Home, not only with Profile mounted. */}
              <AccountLifecycleStepBridge />
              <NativePrivateGoogleConnectorHandoff />
              <LiveActivityBridge />
              <CalendarReminderHost />
            </AgentRuntimeStateProvider>
          </OneLocationInteractionSurfaceProvider>
        </PrivateMailSessionProvider>
      </DirectCallingProvider>
    </>
  );
});

function AppShellFrame({ children, enableRetainedPrimaryTabs = false }: ProvidersProps) {
  const interfaceRevision = useInterfaceRevision();
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const { user, isAuthenticated, loading: authLoading, sessionVerificationRequired, userId } = useAuth();
  useReferralPresence(isAuthenticated && !authLoading && !sessionVerificationRequired ? user : null);
  const { isVaultUnlocked } = useVault();
  const profileReturnFocus = useRef<{ owner: string | null; target: HTMLElement } | null>(null);
  const [profilePaneResume, setProfilePaneResume] = useState<{
    ownerId: string | null;
    location: ProfilePaneLocation;
  }>({
    ownerId: null,
    location: PROFILE_PANE_ROOT_LOCATION,
  });
  // Destination crossings behind the shared back contract. Recorded here
  // because this frame renders for every route, including chrome-less ones,
  // and a screen with no top bar can still be where a destination was entered
  // from. Moves within a destination store nothing.
  //
  // The query is carried deliberately: leaving `/one/location?view=people` for
  // Connect and coming back has to return to the People tab, not to a bare
  // `/one/location`, which is the right screen showing the wrong thing.
  //
  // `pathname`, not `shellPathname`: this is where the person went, not what
  // the shell substituted for an unauthenticated render.
  const search = searchParams?.toString() ?? "";
  const overlayFreeSearch = stripTransientOverlaySearchString(searchParams);
  useEffect(() => {
    const base = pathname || "/";
    recordDestinationEntry(overlayFreeSearch ? `${base}?${overlayFreeSearch}` : base);
  }, [pathname, overlayFreeSearch]);
  // Native browser back (web only -- iOS/Android have their own handlers,
  // see components/app-ui/app-edge-back-gesture.tsx and
  // lib/navigation/android-back.ts) must resolve through the same shared
  // Back contract those two already use.
  useWebHistoryBack(pathname || "/", search);
  useEffect(() => {
    if (!isAuthenticated || authLoading || sessionVerificationRequired || !userId) return;
    touchSubagentFromPathname(pathname, userId);
  }, [authLoading, isAuthenticated, pathname, sessionVerificationRequired, userId]);
  const retainedDeckAdmittedOwnerRef = useRef<string | null>(null);
  const retainedDeckAdmission = resolveRetainedDeckAdmission({
    featureEnabled: enableRetainedPrimaryTabs,
    nativePresentation: customNativePresentationEnabled(),
    isVaultUnlocked,
    userId: userId ?? null,
    isAuthenticated,
    authLoading,
    sessionVerificationRequired,
    admittedOwner: retainedDeckAdmittedOwnerRef.current,
  });
  retainedDeckAdmittedOwnerRef.current = retainedDeckAdmission.admittedOwner;
  const retainedDeckEnabled = retainedDeckAdmission.enabled;

  // The dock follows the pending navigation immediately. Keep the pane
  // optimistic until Next catches up with the matching History write.
  const [optimisticRetainedTab, setOptimisticRetainedTab] = useState<{
    slot: PrimaryRetainedTabSlot;
    pathname: string;
  } | null>(null);
  const deferredHistoryFrameRef = useRef<number | null>(null);
  const cancelRetainedIntentRef = useRef<(() => void) | null>(null);
  const cancelDeferredRetainedHistory = useCallback(() => {
    if (
      deferredHistoryFrameRef.current !== null &&
      typeof window !== "undefined"
    ) {
      window.cancelAnimationFrame(deferredHistoryFrameRef.current);
      deferredHistoryFrameRef.current = null;
      cancelRetainedIntentRef.current?.();
      cancelRetainedIntentRef.current = null;
    }
  }, []);

  useEffect(() => {
    if (!retainedDeckEnabled) {
      cancelDeferredRetainedHistory();
      setOptimisticRetainedTab(null);
    }
  }, [cancelDeferredRetainedHistory, retainedDeckEnabled]);

  useEffect(() => {
    if (!optimisticRetainedTab) return;
    if (
      normalizeStaticExportPathname(pathname || "/") ===
      optimisticRetainedTab.pathname
    ) {
      setOptimisticRetainedTab(null);
    }
  }, [optimisticRetainedTab, pathname]);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const cancelPendingTab = () => {
      cancelDeferredRetainedHistory();
      setOptimisticRetainedTab(null);
    };
    window.addEventListener("popstate", cancelPendingTab);
    window.addEventListener(NATIVE_DEEP_LINK_NAVIGATION_EVENT, cancelPendingTab);
    return () => {
      window.removeEventListener("popstate", cancelPendingTab);
      window.removeEventListener(NATIVE_DEEP_LINK_NAVIGATION_EVENT, cancelPendingTab);
      cancelDeferredRetainedHistory();
    };
  }, [cancelDeferredRetainedHistory]);

  const isPublicKnowledgeWorkspace =
    pathname === ROUTES.WELCOME &&
    ["research", "blog", "developers"].includes(searchParams?.get("tab") ?? "");
  const effectiveRoutePathname =
    retainedDeckEnabled && optimisticRetainedTab !== null
      ? optimisticRetainedTab.pathname
      : pathname;
  const isLocalWorkspaceActive = useLocalWorkspaceActive();
  const shellPathname = useMemo(
    () =>
      (effectiveRoutePathname === ROUTES.HOME ||
        (isDesktopRuntime() && localPageOf(effectiveRoutePathname))) &&
      !isPublicKnowledgeWorkspace &&
      (authLoading ||
        !isAuthenticated ||
        (isDesktopRuntime() && isLocalWorkspaceActive))
        ? ROUTES.LOGIN
        : effectiveRoutePathname,
    [
      authLoading,
      effectiveRoutePathname,
      isAuthenticated,
      isLocalWorkspaceActive,
      isPublicKnowledgeWorkspace,
    ],
  );
  const chromeState = useMemo(
    () => getKaiChromeState(shellPathname),
    [shellPathname],
  );
  const shellPlatform = Capacitor.isNativePlatform() ? "native" : "web";
  const routeLayout = useMemo(
    () => resolveAppRouteLayout(shellPathname, shellPlatform),
    [shellPathname, shellPlatform],
  );
  const routeLayoutMode = routeLayout.mode;
  // Chrome visibility is primarily route-owned. A small set of focused
  // Location flows still keeps the top shell while clearing bottom chrome.
  const hidesPersistentChrome = routeLayout.persistentChrome === "none";
  const locationAction = String(searchParams?.get("action") || "").trim();
  // Ask and Share pin their own Continue/Send action to the bottom edge. On a
  // compact viewport (especially WKWebView with a home-indicator inset), the
  // fixed Agent Bar and tab bar otherwise paint over that action when the
  // roster happens to end near the viewport floor. These task screens retain
  // the top breadcrumb/back affordance and exclusively own the bottom edge.
  const focusedLocationBottomTask = isFocusedLocationBottomTask(
    shellPathname,
    locationAction,
  );
  const focusedLocationChromeFlow =
    shellPathname === ROUTES.ONE_LOCATION &&
    (focusedLocationBottomTask ||
      locationAction === "sms-contacts" ||
      locationAction === "create-circle");
  const connectCircleAction = searchParams?.get("action") ?? null;
  const focusedConnectCircleChromeFlow =
    shellPathname === ROUTES.CONNECT &&
    connectCircleAction !== "circle-detail" &&
    isFocusedConnectCircleTask(
      searchParams?.get("tab") ?? null,
      connectCircleAction,
      searchParams?.get("circleId") ?? null,
    );
  const productionVoiceRouteHidden = isProductionVoiceBarSuppressedRoute({
    pathname,
    shellPathname,
    isAuthenticated,
    useOnboardingChrome: chromeState.useOnboardingChrome,
  });
  const productionVoiceSlotSuppressed = isProductionProfileLegalSubsurface(
    pathname,
    searchParams,
  );
  // Focused tasks clear the bottom command/navigation stack while keeping the
  // top shell route context. Setup pages own their bottom completion actions.
  const bottomChromeHidden =
    productionVoiceRouteHidden ||
    hidesPersistentChrome ||
    routeLayout.persistentChrome === "top-only" ||
    routeLayout.route === ROUTES.ONE_SETUP ||
    routeLayout.route === ROUTES.ONE_SETUP_CONNECTIONS ||
    focusedLocationBottomTask ||
    isPublicEditorialOrLegalRoute(pathname) ||
    focusedConnectCircleChromeFlow;
  const effectiveHideCommandBar =
    chromeState.hideCommandBar ||
    focusedLocationChromeFlow ||
    focusedConnectCircleChromeFlow;
  const topShellRouteProfile = useMemo(() => {
    return resolveTopShellRouteProfile(
      overlayFreeSearch ? `${shellPathname}?${overlayFreeSearch}` : shellPathname,
      shellPlatform,
    );
  }, [overlayFreeSearch, shellPathname, shellPlatform]);
  const topShellModel = topShellRouteProfile.model;
  const routeSwipeTabSet = useMemo(() => {
    if (
      topShellModel.mode === "bar-with-tabs" &&
      (topShellModel.tabs.queryParam === null ||
        topShellModel.tabs.id === "consent")
    ) {
      return topShellModel.tabs;
    }

    return resolveRiaRouteTabSet(
      overlayFreeSearch ? `${shellPathname}?${overlayFreeSearch}` : shellPathname,
    );
  }, [overlayFreeSearch, shellPathname, topShellModel]);
  const topShellMetrics = useMemo(
    () => ({
      shellVisible: topShellModel.mode !== "hidden",
      hasTabs: topShellModel.mode === "bar-with-tabs",
      contentOffsetMode: topShellModel.contentOffsetMode,
    }),
    [topShellModel],
  );
  const topShellScrollResetKey =
    topShellModel.mode === "bar-with-tabs"
      ? `${shellPathname}:${topShellModel.tabs.id}:${topShellModel.tabs.activeValue}`
      : shellPathname;
  const hideGlobalChrome =
    !topShellMetrics.shellVisible || hidesPersistentChrome;
  const profilePaneEnabled =
    isAuthenticated && !authLoading && !sessionVerificationRequired && !hidesPersistentChrome;
  const profilePaneUrlState = useMemo(
    () => resolveProfilePaneUrlState(searchParams),
    [searchParams],
  );
  // Frame-1 synchronous open/close override so tapping Profile starts the slide
  // immediately instead of waiting on Next.js's concurrent useSearchParams update.
  const [profilePaneOptimisticOpen, setProfilePaneOptimisticOpen] = useState<boolean | null>(null);
  const [profilePaneOptimisticLocation, setProfilePaneOptimisticLocation] =
    useState<ProfilePaneLocation | null>(null);
  const profilePaneUrlOpenRef = useRef(profilePaneUrlState.open);
  profilePaneUrlOpenRef.current = profilePaneUrlState.open;
  const profilePaneClosingRef = useRef(false);
  useEffect(() => {
    if (profilePaneOptimisticOpen !== null && profilePaneOptimisticOpen === profilePaneUrlState.open) {
      setProfilePaneOptimisticOpen(null);
    }
    if (profilePaneUrlState.open) {
      profilePaneClosingRef.current = false;
      setProfilePaneOptimisticLocation(null);
    } else {
      profilePaneClosingRef.current = false;
    }
  }, [profilePaneOptimisticOpen, profilePaneUrlState.open]);
  useEffect(() => {
    // Sync from window.location.search rather than blindly clearing to null:
    // emitHistoryUpdate() dispatches popstate synchronously BEFORE Next.js
    // commits concurrent useSearchParams(), which previously bounced open state
    // (false -> true -> false -> true on open, true -> false -> true -> false on close).
    const onPopState = () => {
      const urlOpen = resolveProfilePaneUrlState(window.location.search).open;
      profilePaneOptimisticOpenRef.current = urlOpen;
      if (!urlOpen) {
        profilePaneClosingRef.current = false;
        setProfilePaneOptimisticLocation(null);
      }
      setProfilePaneOptimisticOpen(
        urlOpen === profilePaneUrlOpenRef.current ? null : urlOpen,
      );
    };
    window.addEventListener("popstate", onPopState);
    return () => window.removeEventListener("popstate", onPopState);
  }, []);
  const profilePaneOpen =
    profilePaneEnabled && (profilePaneOptimisticOpen ?? profilePaneUrlState.open);
  const profilePaneResumeLocation = profilePaneResume.ownerId === userId
    ? profilePaneResume.location : PROFILE_PANE_ROOT_LOCATION;
  const isFullscreenTopFlow = routeLayoutMode === "flow";
  const shouldLockFullscreenRoot = isFullscreenTopFlow || hidesPersistentChrome;
  const isFoundationRoute = isFoundationPublicRoute(pathname);
  const isPublicStandaloneRoute = isFoundationRoute && pathname !== ROUTES.HOME;
  const isCanonicalChatRoute = shellPathname === "/" && isAuthenticated;
  const normalizedShellPathname = normalizeStaticExportPathname(shellPathname || "/");
  const rootRedirectTarget = searchParams?.get("redirect") || "";
  const hasExplicitRootRedirect = Boolean(
    rootRedirectTarget && rootRedirectTarget !== ROUTES.HOME,
  );
  const rootInviteMarkers = searchParams?.getAll("invite") ?? [];
  const isRootOneInvitation =
    rootInviteMarkers.length === 1 &&
    rootInviteMarkers[0] === "one" &&
    !rootRedirectTarget;
  const activeRetainedSlot = resolveRetainedPrimaryTabSlot(
    normalizedShellPathname,
    {
      enabled: retainedDeckEnabled,
      isPublicKnowledgeWorkspace,
      hasExplicitRootRedirect,
      isOneInvitation: isRootOneInvitation,
    },
  );
  const isConsentSurfaceRoute =
    normalizedShellPathname === ROUTES.CONSENTS ||
    normalizedShellPathname.startsWith(`${ROUTES.CONSENTS}/`) ||
    normalizedShellPathname === "/one/consents" ||
    normalizedShellPathname.startsWith("/one/consents/") ||
    normalizedShellPathname === ROUTES.LEGACY_CONSENTS ||
    normalizedShellPathname.startsWith(`${ROUTES.LEGACY_CONSENTS}/`);
  const isProfileSurfaceRoute =
    normalizedShellPathname === ROUTES.PROFILE ||
    normalizedShellPathname.startsWith(`${ROUTES.PROFILE}/`) ||
    normalizedShellPathname === "/profile" ||
    normalizedShellPathname.startsWith("/profile/");
  const focusedLocationMap = isFocusedLocationMapRoute(normalizedShellPathname);
  const showNotificationPermissionDialog =
    isAuthenticated &&
    !authLoading &&
    !sessionVerificationRequired &&
    !hidesPersistentChrome &&
    !isCanonicalChatRoute &&
    !shouldLockFullscreenRoot &&
    !chromeState.useOnboardingChrome &&
    !isPublicRoute(normalizedShellPathname) &&
    !isOneSetupSurfaceRoute(normalizedShellPathname) &&
    !isConsentSurfaceRoute &&
    !isProfileSurfaceRoute &&
    !focusedLocationMap &&
    !focusedLocationChromeFlow &&
    !focusedConnectCircleChromeFlow &&
    !profilePaneOpen;
  const signedInShellContentOffset = useMemo(
    () =>
      resolveSignedInShellContentOffset({
        shellVisible: topShellMetrics.shellVisible,
        routeLayoutMode,
        localOffset: routeLayout.pageTopLocalOffset,
      }),
    [
      routeLayout.pageTopLocalOffset,
      routeLayoutMode,
      topShellMetrics.shellVisible,
    ],
  );
  const topShellRouteStyle = useMemo(
    () =>
      ({
        ...signedInShellContentOffset.style,
        // The fixed tab row is already included in --top-shell-reserved-height.
        // Do not add a second route-body spacer: it creates an obvious blank
        // band between tabs and the primary header on every workspace.
        "--page-top-local-offset": topShellMetrics.hasTabs
          ? routeLayout.pageTopLocalOffset || "0px"
          : routeLayout.pageTopLocalOffset || "0px",
        // Derived top-shell geometry, declared at route-shell scope. It lives
        // in one exported function because CSS substitutes a custom property
        // with the values present where it is DECLARED -- so a root-only
        // definition bakes in the root's `0px` tabs and 8px fade and keeps
        // them. Anything reproducing the shell (the layout contract) reads the
        // same function rather than copying a subset.
        ...resolveTopShellGeometryStyle({ hasTabs: topShellMetrics.hasTabs }),
        "--top-ambient-tab-tail-midpoint": "8px",
        "--kai-route-content-gap": topShellMetrics.hasTabs ? "28px" : "20px",
        "--kai-route-content-gap-sm": topShellMetrics.hasTabs ? "32px" : "24px",
        "--app-top-shell-visible": topShellMetrics.shellVisible ? "1" : "0",
        "--app-top-has-tabs": topShellMetrics.hasTabs ? "1" : "0",
        "--app-top-offset-mode":
          topShellMetrics.contentOffsetMode === "fullscreen-flow"
            ? "fullscreen-flow"
            : "normal",
        "--bottom-chrome-stack-height": bottomChromeHidden
          ? "0px"
          : effectiveHideCommandBar
            ? "var(--app-bottom-shell-height, calc(var(--onboarding-agent-bar-clearance) + 1.5rem))"
            : "var(--app-bottom-shell-height, calc(var(--app-bottom-inset) + var(--kai-command-fixed-ui)))",
        "--bottom-chrome-full-height": bottomChromeHidden
          ? "0px"
          : effectiveHideCommandBar
            ? "calc(var(--app-bottom-shell-height, calc(var(--onboarding-agent-bar-clearance) + 1.5rem)) + var(--bottom-chrome-fade-overscan))"
            : "calc(var(--app-bottom-shell-height, calc(var(--app-bottom-inset) + var(--kai-command-fixed-ui))) + var(--bottom-chrome-fade-overscan))",
        // Sticky actions need only the clearance not already reserved on the
        // scroll root. Fullscreen flows put that padding on their child shell.
        "--app-sticky-bottom-offset":
          shouldLockFullscreenRoot && !hideGlobalChrome
            ? "var(--bottom-chrome-stack-height)"
            : "max(0px, calc(var(--bottom-chrome-stack-height) - var(--app-scroll-bottom-pad)))",
        "--bottom-chrome-visual-height": "var(--bottom-chrome-full-height)",
        "--bottom-chrome-hide-distance": "var(--app-bottom-fixed-ui)",
        // Hidden-shell routes deliberately omit the app navigation, but many
        // of them still render the fixed onboarding Agent Bar. The scroll root
        // owns the clearance for that fixed chrome so feature routes do not
        // need to guess at device safe areas or bar geometry.
        "--app-scroll-bottom-pad": bottomChromeHidden
          ? "0px"
          : isRiaRoute(pathname) || routeLayout.route === ROUTES.ONE_MESSAGES
            ? "var(--bottom-chrome-stack-height)"
            : isOneSetupSurfaceRoute(pathname)
              ? "calc(var(--onboarding-agent-bar-clearance) + 1.5rem)"
              : hideGlobalChrome || isPublicStandaloneRoute
                ? "calc(var(--onboarding-agent-bar-clearance) + 1.5rem)"
                : "var(--bottom-chrome-stack-height)",
      }) as CSSProperties,
    [
      effectiveHideCommandBar,
      shouldLockFullscreenRoot,
      bottomChromeHidden,
      hideGlobalChrome,
      isPublicStandaloneRoute,
      routeLayout.pageTopLocalOffset,
      routeLayout.route,
      signedInShellContentOffset.style,
      topShellMetrics.contentOffsetMode,
      topShellMetrics.hasTabs,
      topShellMetrics.shellVisible,
      pathname,
    ],
  );
  // One controller owns the tokens for both edges. Foundation and onboarding
  // routes intentionally share it with signed-in chrome; their toggles are a
  // presentation variant, never a second material implementation.
  const ambientChromeEnabled =
    (topShellMetrics.shellVisible && !hidesPersistentChrome) ||
    isFoundationRoute ||
    chromeState.useOnboardingChrome;
  // Foundation editorial routes retain the voice-only Agent Bar, but do not
  // render a bottom navigation. Treat that as a pinned bottom-chrome posture:
  // subscribing the shared hide driver when there is no nav travel makes the
  // bar follow scroll progress and visibly bounce on research, blog, and
  // developers pages.
  const foundationVoiceOnlyChrome = isFoundationRoute && !isAuthenticated;
  const hideBottomNavigation =
    effectiveHideCommandBar ||
    foundationVoiceOnlyChrome ||
    isPublicEditorialOrLegalRoute(pathname);
  // RIA and Foundation both use a persistent-but-pinned lower utility. Keep
  // the scroll-hide driver for ordinary signed-in navigation only.
  const nativeNavigationInstalled = useNativeNavigationInstalled();
  const nativeScrollFollowing = useNativeNavigationScrollFollowing();
  // Only negotiated wrappers project the shared scroll owner into native
  // presentation. Older wrappers keep the coherent pinned fallback.
  const pinnedBottomChrome =
    isRiaRoute(pathname) ||
    foundationVoiceOnlyChrome ||
    (nativeNavigationInstalled && !nativeScrollFollowing);
  // Stable identity: AppShellFrame re-renders on every pathname and query
  // change, and a fresh model object each time re-rendered the whole bottom
  // chrome (navbar, agent bar, masks) on every tab switch.
  const bottomShellModel = useMemo(
    () => ({
      navigationHidden: hideBottomNavigation,
      // Chat and Messages project their composers into the retained Agent Dock. Neither
      // also shows the idle global voice launcher. Active commands remain cancellable.
      agentBarHidden:
        isAuthenticated &&
        !authLoading &&
        (pathname === ROUTES.HOME || routeLayout.route === ROUTES.ONE_MESSAGES),
      retainedChatHeightScoped: retainedDeckEnabled && activeRetainedSlot !== null,
      includeComposerHeight: routeLayout.route === ROUTES.ONE_MESSAGES,
      voiceSlotSuppressed: productionVoiceSlotSuppressed,
      hidden: bottomChromeHidden,
    }),
    [
      activeRetainedSlot,
      bottomChromeHidden,
      hideBottomNavigation,
      isAuthenticated,
      authLoading,
      pathname,
      productionVoiceSlotSuppressed,
      retainedDeckEnabled,
      routeLayout.route,
    ],
  );
  // Drive the bottom-chrome hide animation through a CSS variable instead of a
  // render-coupled value. Reading the continuous scroll progress in this root
  // shell re-rendered the entire provider subtree on every scroll frame, which
  // made pages like /consents appear to reload on scroll. This hook writes
  // `--bottom-chrome-progress` to the document root imperatively and returns
  // nothing, so scrolling no longer re-renders the React tree.
  // Pinned routes disable the shared hide driver (the hook's disabled branch
  // writes --bottom-chrome-progress:0). This shell renders above
  // PersonaProvider, so route state is the stable source of truth here.
  // Motion authority follows the bottom navigation. The persistent Agent Bar
  // travels with it; neither needs a full-width background fade.
  useKaiBottomChromeProgressCssVar(
    !chromeState.useOnboardingChrome &&
      !pinnedBottomChrome &&
      !bottomChromeHidden,
  );
  // Add root platform classes and native shell browser-callout suppression for iOS/Android.
  useEffect(() => {
    if (typeof document === "undefined") return;
    const root = document.documentElement;
    const isNative = Capacitor.isNativePlatform();
    const platform = isNative ? Capacitor.getPlatform() : "web";
    root.classList.toggle("native-ios", isNative && platform === "ios");
    root.classList.toggle("native-android", isNative && platform === "android");
    const removeCalloutGuard = isNative ? installNativeCalloutGuard(document) : undefined;
    return () => {
      removeCalloutGuard?.();
      root.classList.remove("native-ios");
      root.classList.remove("native-android");
    };
  }, []);

  // The shared route envelope is the only page-transition owner. In
  // particular, onboarding must not receive a second per-element entrance
  // after the canonical exit → enter motion has settled.
  useRouteTransition();
  // Query-backed workspace tabs share one pathname, so pathname-only reset
  // leaves the next tab at the previous panel's scroll depth. The resolved
  // shell selection is the navigation key: click, swipe, history, and direct
  // query entry all reset the one shared app scroll root consistently.
  useScrollReset(topShellScrollResetKey, {
    enabled: activeRetainedSlot === null,
    afterLayout: retainedDeckEnabled,
    behavior: "auto",
  });

  // A tab change, and Profile closing back onto a tab, show the tab bar in
  // the first painted frame (layout effect), never a frame late.
  useRevealBottomChromeOnNavigation(topShellScrollResetKey, profilePaneOpen);

  useEffect(() => {
    setProfilePaneResume((current) => {
      if (current.ownerId !== userId) return {
        ownerId: userId, location: profilePaneUrlState.open
          ? profilePaneUrlState.location : PROFILE_PANE_ROOT_LOCATION,
      };
      return profilePaneUrlState.open
        ? { ownerId: userId, location: profilePaneUrlState.location } : current;
    });
  }, [profilePaneUrlState, userId]);

  useEffect(() => {
    if (authLoading || isAuthenticated || !profilePaneUrlState.open) return;
    const activePathname = pathname || ROUTES.ONE_HOME;
    // Protected routes (e.g. `/one?profile_pane=1&profile_panel=account#email-updates`)
    // are handed off to `/login?redirect=...` by `VaultLockGuard` / `SignedInGate`;
    // only public shell routes strip stale signed-out pane query params in place.
    if (!isPublicRoute(activePathname)) return;
    clearProfilePaneQuery(activePathname, searchParams);
  }, [
    authLoading,
    isAuthenticated,
    pathname,
    profilePaneUrlState.open,
    searchParams,
  ]);

  const profilePaneOpenRafRef = useRef<number | null>(null);
  const profilePaneOptimisticOpenRef = useRef(false);
  useEffect(() => {
    if (!profilePaneUrlState.open && !profilePaneOptimisticOpen) {
      profilePaneOptimisticOpenRef.current = false;
    }
  }, [profilePaneOptimisticOpen, profilePaneUrlState.open]);
  const cancelPendingProfilePaneOpen = useCallback(() => {
    if (profilePaneOpenRafRef.current !== null && typeof window !== "undefined") {
      window.cancelAnimationFrame(profilePaneOpenRafRef.current);
      profilePaneOpenRafRef.current = null;
    }
  }, []);

  useEffect(() => {
    const handleProfilePaneOpen = (event: Event) => {
      // Answer the requester so a caller that must know (voice) never reports
      // an open that the shell silently dropped.
      const detail = (event as CustomEvent<ProfilePaneOpenDetail>).detail;
      const report = detail?.onResult;
      if (!profilePaneEnabled) {
        report?.("unavailable");
        return;
      }
      // The native pane consumes the current History entry synchronously.
      // Next's concurrent query snapshot may still describe the just-closed
      // pane; it must not discard a fresh Open as already_open.
      const entrySearch = new URLSearchParams(window.location.search);
      if (
        profilePaneOptimisticOpenRef.current ||
        resolveProfilePaneUrlState(entrySearch).open
      ) {
        report?.("already_open");
        return;
      }
      // Close any opposite edge drawer (Chat History) before sliding Profile in.
      requestOtherSidePanesClose("right");
      const target = (event as CustomEvent<ProfilePaneOpenDetail>).detail?.returnFocus;
      profileReturnFocus.current = target?.isConnected ? { owner: userId, target } : null;
      const nextPathname = window.location.pathname || pathname || ROUTES.ONE_HOME;
      const nextLocation = detail?.destination?.location ?? profilePaneResumeLocation;
      const nextReturnsToOrigin = detail?.destination?.returnsToOrigin;
      profilePaneClosingRef.current = false;
      profilePaneOptimisticOpenRef.current = true;
      setProfilePaneOptimisticLocation(nextLocation);
      setProfilePaneOptimisticOpen(true);
      // Defer URL history + root searchParams cascade one frame behind the
      // optimistic GPU transform flip so the slide never stalls mid-flight.
      cancelPendingProfilePaneOpen();
      const syncUrl = () => {
        profilePaneOpenRafRef.current = null;
        if (!profilePaneOptimisticOpenRef.current) return;
        startTransition(() => {
          openProfilePane(
            nextPathname,
            entrySearch,
            nextLocation,
            { returnsToOrigin: nextReturnsToOrigin },
          );
        });
      };
      if (typeof window !== "undefined" && typeof window.requestAnimationFrame === "function") {
        profilePaneOpenRafRef.current = window.requestAnimationFrame(syncUrl);
      } else {
        syncUrl();
      }
      if (detail?.source === "native_swipe") appHaptic("selection");
      report?.("opening");
    };
    window.addEventListener(PROFILE_PANE_OPEN_EVENT, handleProfilePaneOpen);
    return () => {
      cancelPendingProfilePaneOpen();
      window.removeEventListener(
        PROFILE_PANE_OPEN_EVENT,
        handleProfilePaneOpen,
      );
    };
  }, [
    cancelPendingProfilePaneOpen,
    pathname,
    profilePaneEnabled,
    profilePaneResumeLocation,
    userId,
  ]);

  const handleProfilePaneOpenChange = useCallback(
    (nextOpen: boolean) => {
      const entryPathname = window.location.pathname || pathname || ROUTES.ONE_HOME;
      const entrySearch = new URLSearchParams(window.location.search);
      if (nextOpen) {
        requestOtherSidePanesClose("right");
        profilePaneClosingRef.current = false;
        profilePaneOptimisticOpenRef.current = true;
        setProfilePaneOptimisticLocation(profilePaneResumeLocation);
        setProfilePaneOptimisticOpen(true);
        if (!resolveProfilePaneUrlState(entrySearch).open) {
          openProfilePane(
            entryPathname,
            entrySearch,
            profilePaneResumeLocation,
          );
        }
        return;
      }
      if (profilePaneClosingRef.current && !profilePaneOptimisticOpenRef.current) {
        return;
      }
      cancelPendingProfilePaneOpen();
      const hadOpenUrl = resolveProfilePaneUrlState(entrySearch).open;
      profilePaneOptimisticOpenRef.current = false;
      setProfilePaneOptimisticLocation(null);
      setProfilePaneOptimisticOpen(false);
      if (!hadOpenUrl) {
        return;
      }
      profilePaneClosingRef.current = true;
      startTransition(() => {
        closeProfilePane(entryPathname, entrySearch);
      });
    },
    [cancelPendingProfilePaneOpen, pathname, profilePaneResumeLocation],
  );

  useEffect(() => {
    const handleOtherSidePaneOpening = (event: Event) => {
      const detail = (event as CustomEvent<SidePaneCloseDetail>).detail;
      if (detail?.openingSide !== "left") return;
      const entrySearch = new URLSearchParams(window.location.search);
      if (
        profilePaneOptimisticOpenRef.current ||
        profilePaneOpenRafRef.current !== null ||
        resolveProfilePaneUrlState(entrySearch).open
      ) {
        handleProfilePaneOpenChange(false);
      }
    };
    window.addEventListener(SIDE_PANE_CLOSE_EVENT, handleOtherSidePaneOpening);
    return () => {
      window.removeEventListener(SIDE_PANE_CLOSE_EVENT, handleOtherSidePaneOpening);
    };
  }, [handleProfilePaneOpenChange]);

  const retainedDeckEnabledRef = useRef(retainedDeckEnabled);
  retainedDeckEnabledRef.current = retainedDeckEnabled;
  const activeRetainedSlotRef = useRef(activeRetainedSlot);
  activeRetainedSlotRef.current = activeRetainedSlot;

  useEffect(() => {
    const handleInternalNavigation = (event: Event) => {
      const customEvent = event as CustomEvent<InternalAppNavigationRequest>;
      acknowledgeInternalAppNavigation(customEvent.detail);
      const href = String(customEvent.detail?.href || "").trim();
      if (!href.startsWith("/") || href.startsWith("//")) {
        return;
      }
      const replace = Boolean(customEvent.detail?.replace);
      const scroll = customEvent.detail?.scroll ?? false;
      // Peer tabs keep the route tree. Let the pressed pill paint before
      // revealing the next Activity and notifying History subscribers.
      beginRouteTransition(
        href,
        (markRetainedSwap) => {
          if (
            retainedDeckEnabledRef.current &&
            activeRetainedSlotRef.current !== null &&
            typeof window !== "undefined"
          ) {
            try {
              const targetUrl = new URL(href, window.location.origin);
              const normalizedTargetPath = normalizeStaticExportPathname(
                targetUrl.pathname || "/",
              );
              const targetRedirect =
                targetUrl.searchParams.get("redirect") || "";
              const targetInvite = targetUrl.searchParams.getAll("invite");
              const targetSlot = resolveRetainedPrimaryTabSlot(
                normalizedTargetPath,
                {
                  enabled: true,
                  isPublicKnowledgeWorkspace:
                    targetUrl.pathname === ROUTES.WELCOME &&
                    ["research", "blog", "developers"].includes(
                      targetUrl.searchParams.get("tab") ?? "",
                    ),
                  hasExplicitRootRedirect: Boolean(
                    targetRedirect && targetRedirect !== ROUTES.HOME,
                  ),
                  isOneInvitation:
                    targetInvite.length === 1 &&
                    targetInvite[0] === "one" &&
                    !targetRedirect,
                },
              );
              if (targetSlot !== null) {
                cancelDeferredRetainedHistory();
                const alreadyAtTarget =
                  normalizeStaticExportPathname(window.location.pathname || "/") ===
                    normalizedTargetPath &&
                  window.location.search === targetUrl.search;
                if (alreadyAtTarget) {
                  setOptimisticRetainedTab(null);
                } else {
                  const reveal = () => setOptimisticRetainedTab({
                    slot: targetSlot,
                    pathname: normalizedTargetPath,
                  });
                  const cancelSwap = markRetainedSwap?.();
                  const commitHistory = () => {
                    deferredHistoryFrameRef.current = null;
                    cancelRetainedIntentRef.current = null;
                    startTransition(() => {
                      if (replace) {
                        window.history.replaceState(null, "", href);
                      } else {
                        window.history.pushState(null, "", href);
                      }
                    });
                  };
                  if (typeof window.requestAnimationFrame === "function") {
                    cancelRetainedIntentRef.current = cancelSwap;
                    if (customEvent.detail?.source === "tap") {
                      // rAF runs *before* paint. Keep this callback empty of
                      // route work so a press can paint first, even on a slow
                      // panel. Either frame remains cancellable on back/lock.
                      deferredHistoryFrameRef.current = window.requestAnimationFrame(() => {
                        deferredHistoryFrameRef.current = window.requestAnimationFrame(() => {
                          reveal();
                          commitHistory();
                        });
                      });
                    } else {
                      reveal();
                      deferredHistoryFrameRef.current = window.requestAnimationFrame(commitHistory);
                    }
                  } else {
                    reveal();
                    commitHistory();
                  }
                }
                return;
              }
            } catch {
              // Fall back to router navigation on malformed URL.
            }
          }
          cancelDeferredRetainedHistory();
          setOptimisticRetainedTab(null);
          if (replace) {
            router.replace(href, { scroll });
            return;
          }
          router.push(href, { scroll });
        },
        customEvent.detail?.source ?? "programmatic",
        customEvent.detail?.transitionMode ?? "full",
        customEvent.detail?.feedback,
      );
    };

    window.addEventListener(
      INTERNAL_APP_NAVIGATION_REQUEST_EVENT,
      handleInternalNavigation,
    );
    const pendingNavigation = consumePendingInternalAppNavigation();
    if (pendingNavigation) {
      handleInternalNavigation(
        new CustomEvent<InternalAppNavigationRequest>(
          INTERNAL_APP_NAVIGATION_REQUEST_EVENT,
          { detail: pendingNavigation },
        ),
      );
    }
    return () => {
      window.removeEventListener(
        INTERNAL_APP_NAVIGATION_REQUEST_EVENT,
        handleInternalNavigation,
      );
    };
  }, [cancelDeferredRetainedHistory, router]);

  // Shell geometry mirrored onto <html>: changed values only, restored on
  // unmount (lib/navigation/root-shell-mirror.ts explains why). While moving
  // among the 4 retained primary tabs, each retained pane scopes its own top
  // and bottom custom properties locally so <html> never triggers a full-tree
  // custom-property style recalculation in WebKit/Blink on peer tab switches.
  const rootMirrorRef = useRef<RootShellMirror | null>(null);
  const rootMirrorSeededForRetainedDeckRef = useRef(false);
  useEffect(() => {
    if (typeof document === "undefined") return;
    if (activeRetainedSlot !== null) {
      if (rootMirrorSeededForRetainedDeckRef.current) {
        return;
      }
      rootMirrorSeededForRetainedDeckRef.current = true;
    } else {
      rootMirrorSeededForRetainedDeckRef.current = false;
    }
    rootMirrorRef.current ??= createRootShellMirror(document.documentElement);
    rootMirrorRef.current.apply(
      (key) =>
        readCustomVar(topShellRouteStyle, key) ||
        readCustomVar(signedInShellContentOffset.style, key),
      {
        appShellOffsetMode: signedInShellContentOffset.mode,
        appShellRouteLayout: routeLayoutMode,
        appTopShellProfile: topShellRouteProfile.id,
      },
    );
  }, [
    activeRetainedSlot,
    routeLayoutMode,
    signedInShellContentOffset.mode,
    signedInShellContentOffset.style,
    topShellRouteProfile.id,
    topShellRouteStyle,
  ]);

  useEffect(() => {
    const ref = rootMirrorRef;
    return () => {
      ref.current?.restore();
      ref.current = null;
    };
  }, []);

  return (
    <>
      {!hidesPersistentChrome ? (
        <AmbientChromeController enabled={ambientChromeEnabled} />
      ) : null}
      {/* Voice chrome is hoisted ABOVE the page Suspense boundary so it
          mounts exactly once and survives client-side route transitions.
          Inside the boundary it would remount whenever a navigation
          suspends (fallback tree <-> resolved tree swap), cancelling an
          active command capture during a route switch. Both are fixed
          overlays, so position is unaffected. */}
      {!hidesPersistentChrome ? <AgentVoiceEdgeGlow /> : null}
      {!hidesPersistentChrome ? <AppEdgeBackGesture /> : null}
      <PreviousPageKeeper
        pathname={normalizedShellPathname}
        search={searchParams?.toString() ?? ""}
        owner={retainedDeckEnabled ? (userId ?? null) : null}
      />
      <AppProfileEdgeGesture enabled={profilePaneEnabled} />
      <ConsentNotificationProvider>
      <Fragment key={interfaceRevision}>
        <AppBottomShell model={bottomShellModel} />
        {profilePaneEnabled ? (
          <ProfilePane
            owner={userId}
            open={profilePaneOpen}
            pendingLocation={profilePaneOptimisticLocation}
            onOpenChange={handleProfilePaneOpenChange}
            returnFocusRef={profileReturnFocus}
          />
        ) : null}
      </Fragment>
      <WorldModelProvider>
        <ContactInvitationSessionProvider>
          {/* Keep persistent top chrome outside the route Suspense
              boundary. Route data may suspend during a transition,
              but the Profile affordance and its measured animation
              state must not remount with the fallback tree. */}
          <div
            className="flex flex-col flex-1 min-h-0"
            style={topShellRouteStyle}
            data-top-shell-profile={topShellRouteProfile.id}
            data-app-shell-root="true"
            data-app-inline-container={shellPlatform === "web" || undefined}
            data-app-inline-measure={shellPlatform === "web" ? routeLayout.inlineMeasure : undefined}
            data-app-chat-active={isCanonicalChatRoute || undefined}
            data-app-shell-offset-mode={signedInShellContentOffset.mode}
          >
            {interfaceRevision < 0 && (
              <div
                role="status"
                className="fixed inset-0 z-[9999] grid place-items-center bg-background"
              >
                Applying interface
              </div>
            )}
            <NativeWorkspaceSeat />
            {/* Chat has no top bar. WebKit restyles all that follows a removed
                element, here every kept tab, so the bar leaves from its own box. */}
            <div className="contents">
              {!hidesPersistentChrome && !isCanonicalChatRoute ? (
                <AppTopShell key={interfaceRevision} model={topShellModel} />
              ) : null}
            </div>
            <Suspense
              fallback={
                <>
                  {/* Flex container for proper scroll behavior */}
                  {/* infinity-scroll-edge stamps active/edge attributes imperatively
                      from AmbientChromeController before suspended routes finish hydrating. */}
                  <div
                    className="flex flex-col flex-1 min-h-0"
                    suppressHydrationWarning
                    data-infinity-scroll-stage={
                      !isCanonicalChatRoute &&
                      !hideGlobalChrome &&
                      !shouldLockFullscreenRoot
                        ? "route"
                        : undefined
                    }
                  >
                    <div
                      data-app-scroll-root="true"
                      data-app-scroll-mode={
                        isCanonicalChatRoute
                          ? "fullscreen-flow"
                          : hideGlobalChrome
                            ? "hidden-shell"
                            : shouldLockFullscreenRoot
                              ? "fullscreen-flow"
                              : "standard"
                      }
                      className={
                        isCanonicalChatRoute
                          ? "flex-1 overflow-hidden relative z-10 min-h-0 flex flex-col h-full"
                          : hideGlobalChrome
                            ? "flex-1 overflow-y-auto overflow-x-hidden overscroll-x-none touch-pan-y pb-[var(--app-scroll-bottom-pad,var(--onboarding-agent-bar-clearance))] relative z-10 min-h-0"
                            : shouldLockFullscreenRoot
                              ? "flex-1 overflow-y-auto overflow-x-hidden overscroll-x-none touch-pan-y relative z-10 min-h-0"
                              : "flex-1 overflow-y-auto overflow-x-hidden overscroll-x-none touch-pan-y pb-[var(--app-scroll-bottom-pad,var(--app-bottom-content-clearance))] relative z-10 min-h-0"
                      }
                    >
                      {!hideGlobalChrome &&
                      !shouldLockFullscreenRoot &&
                      !isCanonicalChatRoute ? (
                        <div data-app-shell-top-spacer="true" aria-hidden />
                      ) : null}
                      <div
                        data-app-shell-content="true"
                        className={
                          isCanonicalChatRoute || shouldLockFullscreenRoot
                            ? "min-h-0 h-full flex-1 flex flex-col"
                            : "min-h-0"
                        }
                      >
                        <RiaAwareTopShellRouteSwipe tabSet={routeSwipeTabSet}>
                          <OnboardingJourneyGuard>
                            <MemoizedRouteContent>{children}</MemoizedRouteContent>
                          </OnboardingJourneyGuard>
                        </RiaAwareTopShellRouteSwipe>
                      </div>
                    </div>
                  </div>
                </>
              }
            >
                <ConsentSheetProvider>
                  <RetainedPrimaryTabDeck
                    key={`${userId ?? "anon"}:${interfaceRevision}`}
                    enabled={retainedDeckEnabled}
                    activeSlot={activeRetainedSlot}
                    ownerId={userId ?? null}
                    chatReturnTo={
                      activeRetainedSlot === "chat"
                        ? (searchParams?.get("return_to") ?? null)
                        : null
                    }
                    showNotificationPermissionDialog={showNotificationPermissionDialog}
                  />
                  {activeRetainedSlot === null ? (
                    /* Flex container for proper scroll behavior */
                    /* infinity-scroll-edge stamps active/edge attributes imperatively
                       from AmbientChromeController before suspended routes finish hydrating. */
                    <div
                      data-app-route-stage=""
                      className="flex flex-col flex-1 min-h-0"
                      suppressHydrationWarning
                      data-infinity-scroll-stage={
                        !isCanonicalChatRoute &&
                        !hideGlobalChrome &&
                        !shouldLockFullscreenRoot
                          ? "route"
                          : undefined
                      }
                    >
                      {/* Main scroll container: extends under fixed bar so content can scroll behind it; padding clears bar height */}
                      <div
                        data-app-scroll-root="true"
                        data-app-scroll-mode={
                          isCanonicalChatRoute
                            ? "fullscreen-flow"
                            : hideGlobalChrome
                              ? "hidden-shell"
                              : shouldLockFullscreenRoot
                                ? "fullscreen-flow"
                                : "standard"
                        }
                        className={
                          isCanonicalChatRoute
                            ? "flex-1 overflow-hidden relative z-10 min-h-0 flex flex-col h-full"
                            : hideGlobalChrome
                              ? // Landing/onboarding flows retain a scroll tail for the fixed Agent Bar.
                                "flex-1 overflow-y-auto overflow-x-hidden overscroll-x-none touch-pan-y pb-[var(--app-scroll-bottom-pad,var(--onboarding-agent-bar-clearance))] relative z-10 min-h-0"
                              : shouldLockFullscreenRoot
                                ? // Fullscreen flows keep chrome contract, but permit y-scroll for small devices.
                                  "flex-1 overflow-y-auto overflow-x-hidden overscroll-x-none touch-pan-y relative z-10 min-h-0"
                                : "flex-1 overflow-y-auto overflow-x-hidden overscroll-x-none touch-pan-y pb-[var(--app-scroll-bottom-pad,var(--app-bottom-content-clearance))] relative z-10 min-h-0"
                        }
                      >
                        {!hideGlobalChrome &&
                        !shouldLockFullscreenRoot &&
                        !isCanonicalChatRoute ? (
                          <div data-app-shell-top-spacer="true" aria-hidden />
                        ) : null}
                        <div
                          data-app-shell-content="true"
                          className={
                            isCanonicalChatRoute || shouldLockFullscreenRoot
                              ? "min-h-0 h-full flex-1 flex flex-col"
                              : "min-h-0"
                          }
                        >
                          <RiaAwareTopShellRouteSwipe tabSet={routeSwipeTabSet}>
                            <OnboardingJourneyGuard>
                              <OneNotificationPermissionDialog
                                enabled={showNotificationPermissionDialog}
                                pathname={normalizedShellPathname}
                              />
                              <MemoizedRouteContent>{children}</MemoizedRouteContent>
                            </OnboardingJourneyGuard>
                          </RiaAwareTopShellRouteSwipe>
                        </div>
                      </div>
                    </div>
                  ) : null}
                </ConsentSheetProvider>
            </Suspense>
            <div data-top-bar-travel="" className="contents" />
          </div>
        </ContactInvitationSessionProvider>
      </WorldModelProvider>
      </ConsentNotificationProvider>
    </>
  );
}

export function Providers({ children, enableRetainedPrimaryTabs = false }: ProvidersProps) {
  // Enforce environment-boundary storage isolation synchronously before
  // AuthProvider/VaultProvider read any persisted session, onboarding, or
  // vault cache after an in-place UAT -> Dark Production upgrade.
  if (typeof window !== "undefined") {
    reconcileRuntimeEnvironmentBoundary();
  }
  return (
    <>
      <ProvidersRootNavigationEffects />
      <StepProgressProvider>
        <StatusBarManager />
        <KeyboardInsetManager />
        {/* Step-based progress bar at top of viewport */}
        <StepProgressBar />
        {/* Register native feedback ownership before route effects can publish
            a toast during the first native presentation admission. */}
        <NativeFeedbackToaster />
        <AuthProvider>
          <AzureReturnBootRecovery />
          <AuthenticatedFeedStream />
          <ObservabilityRouteObserver />
          <AttributionLifecycleBridge />
          {/* Session-scoped voice actions ("log me out") live here rather than
              on Profile: a local handler is only offered while it is mounted,
              so a page-scoped registration would make the action depend on
              which tab happened to be open. */}
          <GlobalVoiceActionHandlers />
          {/* A spoken name change is server-owned and can happen from Home;
              this refreshes the identity cache and Firebase user so the
              header and Account agree without the name editor mounted. */}
          <ProfileIdentityVoiceRefresh />
          {/* Keep VaultProvider (in-memory BYOK key custody) above the route
              Suspense boundary so route-level search-param suspensions never
              unmount VaultProvider and drop the user's in-memory vault key. */}
          <CacheProvider>
            <PersonaProvider>
              <VaultProvider>
                <Suspense fallback={null}>
                  <RenderPerfProfiler>
                    <AppDomainProviders>
                      <AppShellFrame enableRetainedPrimaryTabs={enableRetainedPrimaryTabs}>{children}</AppShellFrame>
                    </AppDomainProviders>
                  </RenderPerfProfiler>
                </Suspense>
              </VaultProvider>
            </PersonaProvider>
          </CacheProvider>
        </AuthProvider>
        <TopBarExtensionScope>
          <Toaster visibleToasts={1} closeButton />
        </TopBarExtensionScope>
      </StepProgressProvider>
    </>
  );
}
