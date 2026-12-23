"use client";

import {
  Activity,
  Suspense,
  memo,
  startTransition,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
} from "react";

import ConnectPageClient from "@/app/connect/page-client";
import OneHomePage from "@/app/one/page";
import { AgentChatWorkspace } from "@/components/agent/agent-chat-workspace";
import { PhoneMandateGuard } from "@/components/auth/phone-mandate-guard";
import { NativeTestBeacon } from "@/components/app-ui/native-test-beacon";
import { RetainedTabActiveProvider } from "@/components/app-ui/retained-tab-activity-context";
import { WorkspaceSurfaceErrorBoundary } from "@/components/app-ui/route-error-boundary";
import {
  resolveSignedInShellContentOffset,
  resolveTopShellGeometryStyle,
} from "@/components/app-ui/signed-in-shell-content-offset";
import { SandboxCutoverStatusPill } from "@/components/connections/hussh-pods-cloud-card";
import { FeedWithRecordDetail } from "@/components/feed/feed-funding-detail";
import { OneAppNotificationBanner } from "@/components/feed/feed-push-prompt";
import { OnboardingJourneyGuard } from "@/components/onboarding/onboarding-journey-guard";
import {
  LocationFunnelObserver,
  LocationVaultUnlockedObserver,
} from "@/components/observability/location-funnel-observer";
import { RouteSuspenseFallback } from "@/components/system/route-suspense-fallback";
import { VaultLockGuard } from "@/components/vault/vault-lock-guard";
import { requestInfinityScrollScan } from "@hushh/morphy/ui/infinity-scroll-edge";
import { appInteractionCoordinator } from "@/lib/interaction/interaction-intent-coordinator";
import { VoiceSurfaceActivityBoundary } from "@/lib/finance/actions/voice-surface-activity";
import { ROUTES } from "@/lib/navigation/routes";
import { useRedeemReferralAttribution } from "@/lib/referral/use-redeem-referral-attribution";

export type PrimaryRetainedTabSlot = "chat" | "dashboard" | "connect" | "feed";

const PREWARM_ORDER: readonly PrimaryRetainedTabSlot[] = [
  "chat",
  "dashboard",
  "connect",
  "feed",
];

const RETAINED_SLOT_INDEX: Readonly<Record<PrimaryRetainedTabSlot, number>> = {
  chat: 0,
  dashboard: 1,
  connect: 2,
  feed: 3,
};

const PEER_TAB_GLIDE_SETTLE_MS = 160;

const INITIAL_PREWARM_QUIET_MS = 1200;
const INTER_SLOT_PREWARM_MS = 450;
const MIN_IDLE_SLACK_MS = 6;

export interface RetainedDeckAdmissionInput {
  featureEnabled: boolean;
  nativePresentation: boolean;
  isVaultUnlocked: boolean;
  userId: string | null;
  isAuthenticated: boolean;
  authLoading: boolean;
  sessionVerificationRequired: boolean;
  /** Owner admitted by the last fully settled session, held in memory only. */
  admittedOwner: string | null;
}

export interface RetainedDeckAdmission {
  enabled: boolean;
  admittedOwner: string | null;
}

/**
 * Decide whether the retained tab deck stays mounted.
 *
 * A short session recheck (Firebase re-reporting the same user, a transport
 * blip) must not unmount every tab: that dropped cached chat and scroll and
 * showed "Checking session..." on every return to a tab. While the same
 * owner's recheck is in flight the deck stays mounted; each slot's
 * VaultLockGuard still hides its content behind the privacy gate until the
 * recheck settles. Vault lock, sign-out, a different owner, and native
 * presentation still tear the deck down.
 */
export function resolveRetainedDeckAdmission(
  input: RetainedDeckAdmissionInput,
): RetainedDeckAdmission {
  const closed = { enabled: false, admittedOwner: null };
  if (!input.featureEnabled || input.nativePresentation) return closed;
  if (!input.isVaultUnlocked || !input.userId) return closed;
  const rechecking = input.authLoading || input.sessionVerificationRequired;
  if (!rechecking) {
    return input.isAuthenticated
      ? { enabled: true, admittedOwner: input.userId }
      : closed;
  }
  return input.admittedOwner === input.userId
    ? { enabled: true, admittedOwner: input.userId }
    : closed;
}

export function resolveRetainedPrimaryTabSlot(
  normalizedShellPathname: string,
  options: {
    enabled: boolean;
    isPublicKnowledgeWorkspace: boolean;
    hasExplicitRootRedirect: boolean;
    isOneInvitation: boolean;
  },
): PrimaryRetainedTabSlot | null {
  if (!options.enabled) return null;
  if (normalizedShellPathname === ROUTES.HOME) {
    if (
      options.isPublicKnowledgeWorkspace ||
      options.hasExplicitRootRedirect ||
      options.isOneInvitation
    ) {
      return null;
    }
    return "chat";
  }
  if (normalizedShellPathname === ROUTES.ONE_HOME) return "dashboard";
  if (normalizedShellPathname === ROUTES.CONNECT) return "connect";
  if (normalizedShellPathname === ROUTES.ONE_FEED) return "feed";
  return null;
}

function buildContainedOneSlotStyle(hasTabs: boolean): CSSProperties {
  const offset = resolveSignedInShellContentOffset({
    shellVisible: true,
    routeLayoutMode: "standard",
  });
  return {
    ...offset.style,
    "--page-top-local-offset": "0px",
    ...resolveTopShellGeometryStyle({ hasTabs }),
    "--top-ambient-tab-tail-midpoint": "8px",
    "--kai-route-content-gap": hasTabs ? "28px" : "20px",
    "--kai-route-content-gap-sm": hasTabs ? "32px" : "24px",
    "--app-top-shell-visible": "1",
    "--app-top-has-tabs": hasTabs ? "1" : "0",
    "--app-top-offset-mode": "normal",
    contain: "layout style",
  } as CSSProperties;
}

const STANDARD_ONE_SLOT_STYLE = buildContainedOneSlotStyle(false);
const CHAT_SLOT_CONTAIN_STYLE: CSSProperties = {
  contain: "layout style",
  "--app-top-content-offset": "0px",
  "--app-bottom-shell-height":
    "calc(var(--app-bottom-fixed-ui, 0px) + var(--app-safe-area-bottom-effective, 0px))",
} as CSSProperties;

const SLOT_SURFACE_LABELS: Record<PrimaryRetainedTabSlot, string> = {
  chat: "One",
  dashboard: "Dashboard",
  connect: "Connect",
  feed: "Feed",
};

/**
 * Keeps a primary peer tab mounted in memory without tearing down and
 * re-running 25-60+ React useEffects on every bottom-bar tap, while skipping
 * browser layout/paint when hidden and restoring scroll depth on revisit.
 */
function RetainedTabSlotPane({
  paneId,
  active,
  resolveGlideDirection,
  baseStyle,
  scrollMode,
  scrollClassName,
  withTopSpacer = false,
  contentClassName,
  children,
}: {
  paneId: PrimaryRetainedTabSlot;
  active: boolean;
  resolveGlideDirection: (paneId: PrimaryRetainedTabSlot) => "forward" | "back" | null;
  baseStyle: CSSProperties;
  scrollMode: "fullscreen-flow" | "standard";
  scrollClassName: string;
  withTopSpacer?: boolean;
  contentClassName: string;
  children: ReactNode;
}) {
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const contentRef = useRef<HTMLDivElement | null>(null);
  const savedScrollTopRef = useRef(0);
  const wasActiveRef = useRef(active);
  const hasMountedRef = useRef(false);
  const glideCleanupRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    const scroller = scrollRef.current;
    if (!scroller || scrollMode !== "standard") return;
    const onScroll = () => {
      if (wasActiveRef.current) {
        savedScrollTopRef.current = scroller.scrollTop;
      }
    };
    scroller.addEventListener("scroll", onScroll, { passive: true });
    return () => scroller.removeEventListener("scroll", onScroll);
  }, [scrollMode]);

  useEffect(() => {
    return () => {
      glideCleanupRef.current?.();
      glideCleanupRef.current = null;
    };
  }, []);

  useLayoutEffect(() => {
    const firstMount = !hasMountedRef.current;
    hasMountedRef.current = true;
    const becameActive = !wasActiveRef.current && active;
    wasActiveRef.current = active;
    if (
      becameActive &&
      scrollMode === "standard" &&
      savedScrollTopRef.current > 0 &&
      scrollRef.current
    ) {
      scrollRef.current.scrollTop = savedScrollTopRef.current;
    }

    const content = contentRef.current;
    if (!content) return;
    if (!active) {
      glideCleanupRef.current?.();
      glideCleanupRef.current = null;
      delete content.dataset.retainedTabGlide;
      return;
    }
    const glideDirection = resolveGlideDirection(paneId);
    if (!glideDirection || (!becameActive && !firstMount)) return;

    const reduced =
      typeof window !== "undefined" &&
      typeof window.matchMedia === "function" &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    if (reduced) {
      glideCleanupRef.current?.();
      glideCleanupRef.current = null;
      delete content.dataset.retainedTabGlide;
      return;
    }

    glideCleanupRef.current?.();
    content.dataset.retainedTabGlide = glideDirection;
    const clearGlide = () => {
      window.clearTimeout(timer);
      content.removeEventListener("animationend", onAnimationEnd);
      delete content.dataset.retainedTabGlide;
      if (glideCleanupRef.current === clearGlide) {
        glideCleanupRef.current = null;
      }
    };
    const onAnimationEnd = (event: AnimationEvent) => {
      if (event.target !== content) return;
      clearGlide();
    };
    const timer = window.setTimeout(clearGlide, PEER_TAB_GLIDE_SETTLE_MS);
    content.addEventListener("animationend", onAnimationEnd);
    glideCleanupRef.current = clearGlide;
  }, [active, paneId, resolveGlideDirection, scrollMode]);

  const combinedStyle = useMemo<CSSProperties>(
    () => ({
      ...baseStyle,
      display: active ? "flex" : "none",
    }),
    [active, baseStyle],
  );

  return (
    <VoiceSurfaceActivityBoundary active={active}>
      <div
        className="flex flex-col flex-1 min-h-0"
        style={combinedStyle}
        hidden={!active}
        inert={!active}
        aria-hidden={!active || undefined}
        data-retained-tab-pane={paneId}
        data-infinity-scroll-stage={
          active && scrollMode === "standard" ? "route" : undefined
        }
      >
        <div
          ref={scrollRef}
          data-app-scroll-root={active ? "true" : undefined}
          data-app-scroll-mode={scrollMode}
          className={scrollClassName}
        >
          {withTopSpacer ? (
            <div data-app-shell-top-spacer="true" aria-hidden />
          ) : null}
          <div
            ref={contentRef}
            data-app-shell-content={active ? "true" : undefined}
            className={contentClassName}
          >
            <RetainedTabActiveProvider active={active}>
              <Activity mode={active ? "visible" : "hidden"}>
                <WorkspaceSurfaceErrorBoundary
                  surfaceId={`tab-${paneId}`}
                  surfaceLabel={SLOT_SURFACE_LABELS[paneId]}
                >
                  {children}
                </WorkspaceSurfaceErrorBoundary>
              </Activity>
            </RetainedTabActiveProvider>
          </div>
        </div>
      </div>
    </VoiceSurfaceActivityBoundary>
  );
}

const RetainedChatSlotBody = memo(function RetainedChatSlotBody({
  showDialog,
}: {
  showDialog: boolean;
}) {
  return (
    <Suspense fallback={null}>
      <OnboardingJourneyGuard>
        {showDialog ? (
          <OneAppNotificationBanner
            enabled={false}
            dialogEnabled
            pathname={ROUTES.HOME}
          />
        ) : null}
        <VaultLockGuard>
          <PhoneMandateGuard>
            <NativeTestBeacon
              routeId="/"
              marker="native-route-home"
              authState="authenticated"
              dataState="loaded"
            />
            <AgentChatWorkspace retainedCanonicalRoot />
            <SandboxCutoverStatusPill />
          </PhoneMandateGuard>
        </VaultLockGuard>
      </OnboardingJourneyGuard>
    </Suspense>
  );
});

const RetainedDashboardSlotBody = memo(function RetainedDashboardSlotBody({
  showDialog,
}: {
  showDialog: boolean;
}) {
  return (
    <Suspense fallback={null}>
      <OnboardingJourneyGuard>
        {showDialog ? (
          <OneAppNotificationBanner
            enabled={false}
            dialogEnabled
            pathname={ROUTES.ONE_HOME}
          />
        ) : null}
        <LocationFunnelObserver />
        <VaultLockGuard>
          <LocationVaultUnlockedObserver />
          <PhoneMandateGuard>
            <OneHomePage />
          </PhoneMandateGuard>
        </VaultLockGuard>
      </OnboardingJourneyGuard>
    </Suspense>
  );
});

const RetainedConnectSlotBody = memo(function RetainedConnectSlotBody({
  showDialog,
}: {
  showDialog: boolean;
}) {
  return (
    <Suspense fallback={null}>
      <OnboardingJourneyGuard>
        {showDialog ? (
          <OneAppNotificationBanner
            enabled={false}
            dialogEnabled
            pathname={ROUTES.CONNECT}
          />
        ) : null}
        <LocationFunnelObserver />
        <VaultLockGuard>
          <LocationVaultUnlockedObserver />
          <PhoneMandateGuard>
            <ConnectPageClient />
          </PhoneMandateGuard>
        </VaultLockGuard>
      </OnboardingJourneyGuard>
    </Suspense>
  );
});

const RetainedFeedSlotBody = memo(function RetainedFeedSlotBody({
  showBanner,
  showDialog,
}: {
  showBanner: boolean;
  showDialog: boolean;
}) {
  return (
    <Suspense fallback={null}>
      <OnboardingJourneyGuard>
        <OneAppNotificationBanner
          enabled={showBanner}
          dialogEnabled={showDialog}
          pathname={ROUTES.ONE_FEED}
        />
        <LocationFunnelObserver />
        <VaultLockGuard>
          <LocationVaultUnlockedObserver />
          <PhoneMandateGuard>
            <Suspense fallback={<RouteSuspenseFallback label="Loading feed…" />}>
              <FeedWithRecordDetail />
            </Suspense>
          </PhoneMandateGuard>
        </VaultLockGuard>
      </OnboardingJourneyGuard>
    </Suspense>
  );
});

type RetainedPrimaryTabDeckProps = {
  enabled: boolean;
  activeSlot: PrimaryRetainedTabSlot | null;
  showFeedNotificationBanner: boolean;
  showNotificationPermissionDialog: boolean;
};

export const RetainedPrimaryTabDeck = memo(function RetainedPrimaryTabDeck(
  props: RetainedPrimaryTabDeckProps,
) {
  // Unmount the inner admitted deck when vault admission closes so a real
  // vault lock resets warmed peer flags instead of recreating all four
  // workspaces simultaneously on the very first unlocked render.
  if (!props.enabled) return null;
  return <RetainedPrimaryTabDeckInner {...props} />;
});

const RetainedPrimaryTabDeckInner = memo(function RetainedPrimaryTabDeckInner({
  enabled,
  activeSlot,
  showFeedNotificationBanner,
  showNotificationPermissionDialog,
}: RetainedPrimaryTabDeckProps) {
  useRedeemReferralAttribution();
  const previousActiveSlotRef = useRef<PrimaryRetainedTabSlot | null>(activeSlot);
  const pointerActiveRef = useRef(false);
  const resolveGlideDirection = useCallback(
    (paneId: PrimaryRetainedTabSlot): "forward" | "back" | null => {
      const previous = previousActiveSlotRef.current;
      if (previous === null || previous === paneId) return null;
      return RETAINED_SLOT_INDEX[paneId] > RETAINED_SLOT_INDEX[previous]
        ? "forward"
        : "back";
    },
    [],
  );

  useLayoutEffect(() => {
    previousActiveSlotRef.current = activeSlot;
  }, [activeSlot]);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const onPointerDown = () => {
      pointerActiveRef.current = true;
    };
    const onPointerRelease = () => {
      pointerActiveRef.current = false;
    };
    window.addEventListener("pointerdown", onPointerDown, { passive: true, capture: true });
    window.addEventListener("pointerup", onPointerRelease, { passive: true, capture: true });
    window.addEventListener("pointercancel", onPointerRelease, { passive: true, capture: true });
    return () => {
      window.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("pointerup", onPointerRelease, true);
      window.removeEventListener("pointercancel", onPointerRelease, true);
    };
  }, []);

  const [prewarmEpoch, setPrewarmEpoch] = useState(0);
  const [warmed, setWarmed] = useState<Record<PrimaryRetainedTabSlot, boolean>>(
    () => ({
      chat: activeSlot === "chat",
      dashboard: activeSlot === "dashboard",
      connect: activeSlot === "connect",
      feed: activeSlot === "feed",
    }),
  );

  const effectiveWarmed = useMemo(
    () =>
      activeSlot && !warmed[activeSlot]
        ? { ...warmed, [activeSlot]: true }
        : warmed,
    [activeSlot, warmed],
  );

  useEffect(() => {
    if (activeSlot && !warmed[activeSlot]) {
      setWarmed((prev) =>
        prev[activeSlot] ? prev : { ...prev, [activeSlot]: true },
      );
    }
  }, [activeSlot, warmed]);

  useEffect(() => {
    if (!enabled || typeof window === "undefined") return;
    const nextSlot = PREWARM_ORDER.find((slot) => !effectiveWarmed[slot]);
    if (!nextSlot) return;

    let cancelled = false;
    let idleHandle: number | null = null;
    let unsubscribeNav: (() => void) | null = null;
    let waitingForVisibility = false;
    const win = window as Window & {
      requestIdleCallback?: (
        cb: IdleRequestCallback,
        opts?: IdleRequestOptions,
      ) => number;
      cancelIdleCallback?: (id: number) => void;
    };

    const retryLater = () => {
      if (cancelled) return;
      setPrewarmEpoch((epoch) => epoch + 1);
    };

    const onVisibilityChange = () => {
      if (document.visibilityState === "visible") {
        document.removeEventListener("visibilitychange", onVisibilityChange);
        waitingForVisibility = false;
        retryLater();
      }
    };

    const scheduleVisibilityRetry = () => {
      if (waitingForVisibility) return;
      waitingForVisibility = true;
      document.addEventListener("visibilitychange", onVisibilityChange);
    };

    const scheduleNavRetry = () => {
      if (unsubscribeNav) return;
      unsubscribeNav = appInteractionCoordinator.subscribe(() => {
        const stillInFlight = appInteractionCoordinator
          .getSnapshot()
          .some(
            (intent) =>
              intent.kind === "navigation" &&
              (intent.status === "accepted" || intent.status === "committing"),
          );
        if (!stillInFlight) {
          unsubscribeNav?.();
          unsubscribeNav = null;
          retryLater();
        }
      });
    };

    const warmedCount = Object.values(effectiveWarmed).filter(Boolean).length;
    const delayMs =
      warmedCount <= 1 ? INITIAL_PREWARM_QUIET_MS : INTER_SLOT_PREWARM_MS;

    const timer = window.setTimeout(() => {
      if (cancelled) return;
      if (document.visibilityState === "hidden") {
        scheduleVisibilityRetry();
        return;
      }
      const admit = (deadline?: IdleDeadline) => {
        if (cancelled) return;
        if (document.visibilityState === "hidden") {
          scheduleVisibilityRetry();
          return;
        }
        if (pointerActiveRef.current) {
          retryLater();
          return;
        }
        if (
          deadline &&
          !deadline.didTimeout &&
          typeof deadline.timeRemaining === "function" &&
          deadline.timeRemaining() < MIN_IDLE_SLACK_MS
        ) {
          retryLater();
          return;
        }
        const hasInFlightNav = appInteractionCoordinator
          .getSnapshot()
          .some(
            (intent) =>
              intent.kind === "navigation" &&
              (intent.status === "accepted" || intent.status === "committing"),
          );
        if (hasInFlightNav) {
          scheduleNavRetry();
          return;
        }
        startTransition(() => {
          setWarmed((prev) =>
            prev[nextSlot] ? prev : { ...prev, [nextSlot]: true },
          );
        });
      };
      if (typeof win.requestIdleCallback === "function") {
        idleHandle = win.requestIdleCallback((deadline) => admit(deadline), { timeout: 2000 });
      } else {
        admit();
      }
    }, delayMs);

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
      if (idleHandle !== null && typeof win.cancelIdleCallback === "function") {
        win.cancelIdleCallback(idleHandle);
      }
      unsubscribeNav?.();
      if (waitingForVisibility) {
        document.removeEventListener("visibilitychange", onVisibilityChange);
      }
    };
  }, [effectiveWarmed, enabled, prewarmEpoch]);

  useEffect(() => {
    if (!enabled || activeSlot === null || typeof window === "undefined") return;
    // Defer the scroll-edge scan strictly past the tab-switch commit + paint
    // frame so frame 1 stays free of container queries and layout reads.
    const raf = window.requestAnimationFrame(() => {
      requestInfinityScrollScan();
    });
    return () => window.cancelAnimationFrame(raf);
  }, [activeSlot, enabled]);

  if (!enabled) return null;

  return (
    <>
      {effectiveWarmed.chat ? (
        <RetainedTabSlotPane
          paneId="chat"
          active={activeSlot === "chat"}
          resolveGlideDirection={resolveGlideDirection}
          baseStyle={CHAT_SLOT_CONTAIN_STYLE}
          scrollMode="fullscreen-flow"
          scrollClassName="flex-1 overflow-hidden relative z-10 min-h-0 flex flex-col h-full"
          contentClassName="min-h-0 h-full flex-1 flex flex-col"
        >
          <RetainedChatSlotBody
            showDialog={
              activeSlot === "chat" && showNotificationPermissionDialog
            }
          />
        </RetainedTabSlotPane>
      ) : null}

      {effectiveWarmed.dashboard ? (
        <RetainedTabSlotPane
          paneId="dashboard"
          active={activeSlot === "dashboard"}
          resolveGlideDirection={resolveGlideDirection}
          baseStyle={STANDARD_ONE_SLOT_STYLE}
          scrollMode="standard"
          scrollClassName="flex-1 overflow-y-auto overflow-x-hidden overscroll-x-none touch-pan-y pb-[var(--app-scroll-bottom-pad,var(--app-bottom-content-clearance))] relative z-10 min-h-0"
          withTopSpacer
          contentClassName="min-h-0"
        >
          <RetainedDashboardSlotBody
            showDialog={
              activeSlot === "dashboard" && showNotificationPermissionDialog
            }
          />
        </RetainedTabSlotPane>
      ) : null}

      {effectiveWarmed.connect ? (
        <RetainedTabSlotPane
          paneId="connect"
          active={activeSlot === "connect"}
          resolveGlideDirection={resolveGlideDirection}
          baseStyle={STANDARD_ONE_SLOT_STYLE}
          scrollMode="standard"
          scrollClassName="flex-1 overflow-y-auto overflow-x-hidden overscroll-x-none touch-pan-y pb-[var(--app-scroll-bottom-pad,var(--app-bottom-content-clearance))] relative z-10 min-h-0"
          withTopSpacer
          contentClassName="min-h-0"
        >
          <RetainedConnectSlotBody
            showDialog={
              activeSlot === "connect" && showNotificationPermissionDialog
            }
          />
        </RetainedTabSlotPane>
      ) : null}

      {effectiveWarmed.feed ? (
        <RetainedTabSlotPane
          paneId="feed"
          active={activeSlot === "feed"}
          resolveGlideDirection={resolveGlideDirection}
          baseStyle={STANDARD_ONE_SLOT_STYLE}
          scrollMode="standard"
          scrollClassName="flex-1 overflow-y-auto overflow-x-hidden overscroll-x-none touch-pan-y pb-[var(--app-scroll-bottom-pad,var(--app-bottom-content-clearance))] relative z-10 min-h-0"
          withTopSpacer
          contentClassName="min-h-0"
        >
          <RetainedFeedSlotBody
            showBanner={activeSlot === "feed" && showFeedNotificationBanner}
            showDialog={
              activeSlot === "feed" && showNotificationPermissionDialog
            }
          />
        </RetainedTabSlotPane>
      ) : null}
    </>
  );
});
