"use client";

import {
  Activity,
  Suspense,
  createContext,
  lazy,
  memo,
  startTransition,
  useCallback,
  useContext,
  useEffect,
  useInsertionEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type ComponentType,
} from "react";
import { flushSync } from "react-dom";

import { PhoneMandateGuard } from "@/components/auth/phone-mandate-guard";
import { NativeTestBeacon } from "@/components/app-ui/native-test-beacon";
import {
  RetainedDeckMain,
  RetainedTabActiveProvider,
  useRetainedTabActive,
} from "@/components/app-ui/retained-tab-activity-context";
import { OwnTabAddress } from "@/components/app-ui/own-tab-address";
import { setTabsOpen, settleOpenTabHeight } from "@/components/app-ui/top-bar-route-extension";
import { WorkspaceSurfaceErrorBoundary } from "@/components/app-ui/route-error-boundary";
import {
  resolveSignedInShellContentOffset,
  resolveTopShellGeometryStyle,
} from "@/components/app-ui/signed-in-shell-content-offset";
import { SandboxCutoverStatusPill } from "@/components/connections/hussh-pods-cloud-card";
import { OneNotificationPermissionDialog } from "@/components/feed/feed-push-prompt";
import { OnboardingJourneyGuard } from "@/components/onboarding/onboarding-journey-guard";
import { ProtectedChatEntry } from "@/components/onboarding/protected-chat-entry";
import {
  LocationFunnelObserver,
  LocationVaultUnlockedObserver,
} from "@/components/observability/location-funnel-observer";
import { RouteSuspenseFallback } from "@/components/system/route-suspense-fallback";
import { VaultLockGuard } from "@/components/vault/vault-lock-guard";
import { runCompositorSpring, SPRING_PRESETS } from "@hushh/morphy/physics/closed-form-spring";
import { afterMotion, isMotionActive } from "@hushh/morphy/physics/motion-activity";
import { requestInfinityScrollScan } from "@hushh/morphy/ui/infinity-scroll-edge";
import { appInteractionCoordinator } from "@/lib/interaction/interaction-intent-coordinator";
import { VoiceSurfaceActivityBoundary } from "@/lib/finance/actions/voice-surface-activity";
import { ROUTES } from "@/lib/navigation/routes";
import { liveTopBar, showKeptTopBar } from "@/lib/navigation/top-bar-travel";
import { useRedeemReferralAttribution } from "@/lib/referral/use-redeem-referral-attribution";

// The shell imports this deck even before admission. Request each workspace
// only when its pane opens or the existing idle prewarmer admits it.
const AgentChatWorkspace = lazy(async () => ({
  default: (await import("@/components/agent/agent-chat-workspace")).AgentChatWorkspace,
}));
const OneHomePage = lazy(() => import("@/app/one/page"));
const ConnectPageClient = lazy(() => import("@/app/connect/page-client"));
const FeedWithRecordDetail = lazy(async () => ({
  default: (await import("@/components/feed/feed-funding-detail")).FeedWithRecordDetail,
}));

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

const ROUTE_BY_SLOT: Readonly<Record<PrimaryRetainedTabSlot, string>> = {
  chat: ROUTES.HOME,
  dashboard: ROUTES.ONE_HOME,
  connect: ROUTES.CONNECT,
  feed: ROUTES.ONE_FEED,
};

const PEER_TAB_GLIDE_SETTLE_MS = 160;

/** Below this width two tabs slide past each other. Above it the travel is too long. */
const TAB_SLIDE_MAX_WIDTH_PX = 767;

function tabsSlide(): boolean {
  return typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia(`(max-width: ${TAB_SLIDE_MAX_WIDTH_PX}px)`).matches &&
    !window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

/**
 * Safari works out the styles of a whole tab again each time it stops being
 * hidden, and once more when it hides: 55 and 49 ms for 3,000 elements. On an
 * iPhone a hidden tab therefore stays drawn, parked beside the screen, which
 * costs 2 ms. React still pauses its effects. Chromium keeps what it knew.
 */
function tabsStayDrawn(): boolean {
  return typeof document !== "undefined" && document.documentElement.classList.contains("native-ios");
}

/** Rest between drawing one hidden tab ahead of its first visit and the next. */
const DRAW_AHEAD_QUIET_MS = 900;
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

// Activity pauses effects on hidden panes. Schedule after each visible
// commit, including a lazy workspace that replaces its shell without a tap.
function ScanPaneOnReveal() {
  useEffect(() => {
    const frame = window.requestAnimationFrame(() => requestInfinityScrollScan());
    return () => window.cancelAnimationFrame(frame);
  }, []);
  return null;
}

// Activity pauses hidden effects. Keep the scroll host outside it so the
// pane stays in the layout tree and the deck owns scroll restoration.
const RetainedTabSlotPane = memo(function RetainedTabSlotPane({
  paneId,
  active,
  leaving,
  drawn,
  deferInertUnderDeck = false,
  resolveGlideDirection,
  baseStyle,
  scrollMode,
  scrollClassName,
  withTopSpacer = false,
  contentClassName,
  Body,
}: {
  paneId: PrimaryRetainedTabSlot;
  active: boolean;
  /** No longer the active tab, still painted until it has slid away. */
  leaving: boolean;
  /** Hidden, but kept drawn beside the screen. */
  drawn: boolean;
  /** Hidden under a full-page route (e.g. Finance) after being the active tab. */
  deferInertUnderDeck?: boolean;
  resolveGlideDirection: (paneId: PrimaryRetainedTabSlot) => "forward" | "back" | null;
  baseStyle: CSSProperties;
  scrollMode: "fullscreen-flow" | "standard";
  scrollClassName: string;
  withTopSpacer?: boolean;
  contentClassName: string;
  Body: ComponentType;
}) {
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const contentRef = useRef<HTMLDivElement | null>(null);
  const spacerRef = useRef<HTMLDivElement | null>(null);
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
        // page-slide.ts shows this tab under a leaving page at the same place.
        scroller.dataset.retainedScrollTop = String(scroller.scrollTop);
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
    const root = scrollRef.current;
    const top = savedScrollTopRef.current;
    if (!active || wasActiveRef.current || scrollMode !== "standard" || !root || top <= 0) return;
    // Activity reconnects the header before the first paint. An earlier
    // write can force layout and scroll anchoring then adds the header twice.
    if (typeof ResizeObserver === "undefined") {
      root.scrollTop = top;
      return;
    }
    const observer = new ResizeObserver(() => {
      observer.disconnect();
      if (wasActiveRef.current && root === scrollRef.current) root.scrollTop = top;
    });
    observer.observe(root);
    return () => observer.disconnect();
  }, [active, scrollMode]);

  // This tab holds the height of its own header.
  useLayoutEffect(() => {
    if (active) settleOpenTabHeight();
  }, [active]);

  // The space above the content follows the screen that is open. A tab that
  // slides away, or waits under a page, keeps its own, or its content jumps.
  useLayoutEffect(() => {
    const spacer = spacerRef.current;
    if (!active || !spacer || typeof ResizeObserver === "undefined") return;
    let settled = 0;
    const observer = new ResizeObserver(([entry]) => {
      settled = entry?.borderBoxSize?.[0]?.blockSize ?? entry?.contentRect.height ?? 0;
    });
    observer.observe(spacer);
    return () => {
      observer.disconnect();
      if (settled <= 0) return;
      spacer.style.setProperty("--held-top-space", `${settled}px`);
      spacer.dataset.heldTopSpace = "true";
    };
  }, [active]);

  useEffect(() => {
    if (active || typeof window.matchMedia !== "function") return;
    const letGo = () => { delete spacerRef.current?.dataset.heldTopSpace; };
    const queries = ["(orientation: portrait)", "(max-width: 639px)"].map((query) => window.matchMedia(query));
    queries.forEach((query) => query.addEventListener?.("change", letGo));
    return () => queries.forEach((query) => query.removeEventListener?.("change", letGo));
  }, [active]);

  useLayoutEffect(() => {
    const firstMount = !hasMountedRef.current;
    hasMountedRef.current = true;
    const becameActive = !wasActiveRef.current && active;
    wasActiveRef.current = active;
    const content = contentRef.current;
    if (!content) return;
    if (!active || document.documentElement.classList.contains("native-android")) {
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
    // A phone slides both tabs from the deck instead.
    if (reduced || tabsSlide()) {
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

  const painted = active || leaving;
  const parked = drawn && !painted;
  const sliding = leaving && !active;
  const offscreen = sliding || parked;
  const deferInert = offscreen || deferInertUnderDeck;
  // Inert restyles the pane (including when returning from a full-page route
  // like Finance). Defer it until keyboard traversal needs it.
  const [stepsWithTab, setStepsWithTab] = useState(false);
  useLayoutEffect(() => {
    if (!deferInert || stepsWithTab) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Tab") flushSync(() => setStepsWithTab(true));
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [deferInert, stepsWithTab]);
  useLayoutEffect(() => {
    const content = contentRef.current;
    if (painted || !content) return;
    // Activity has just hidden this one element. Its guards hide things inside
    // it for their own reasons, and nothing here may undo that.
    const sheet = () => content.querySelector<HTMLElement>(":scope > [data-retained-tab-sheet]");
    // A tab that is no longer parked is put back exactly as Activity left it:
    // page-slide.ts looks for that.
    if (!parked) {
      sheet()?.style.setProperty("display", "none", "important");
      return;
    }
    // Activity hides it again after its background pass, or adds it late. An
    // observer answers before the next frame, so nothing is drawn twice.
    const show = () => {
      observer.disconnect();
      observer.observe(content, { childList: true });
      const node = sheet();
      if (!node) return;
      if (node.style.display === "none") node.style.removeProperty("display");
      observer.observe(node, { attributes: true, attributeFilter: ["style"] });
    };
    const observer = new MutationObserver(show);
    show();
    const endless = (content.getAnimations?.({ subtree: true }) ?? []).filter((animation) =>
      animation.playState === "running" && animation.effect?.getTiming().iterations === Infinity);
    for (const animation of endless) animation.pause();
    return () => {
      observer.disconnect();
      for (const animation of endless) if (animation.playState === "paused") animation.play();
    };
  }, [painted, parked]);
  // inert and pointer-events pass down, so setting them on a screen that is
  // still sliding away restyles all of it in the frame the next one opens. A
  // clear sheet blocks touch until it is hidden, when both cost nothing.
  const paneRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const focused = document.activeElement;
    if (deferInert && focused instanceof HTMLElement && paneRef.current?.contains(focused)) focused.blur();
  }, [deferInert]);
  const combinedStyle = useMemo<CSSProperties>(
    () => ({
      ...baseStyle,
      position: "absolute",
      inset: 0,
      display: "flex",
      visibility: painted || parked ? "visible" : "hidden",
      contentVisibility: painted || parked ? "visible" : "hidden",
      pointerEvents: painted || parked ? "auto" : "none",
      contain: painted || parked ? baseStyle.contain : "strict",
      translate: parked ? "-200vw 0" : undefined,
      // The page root announces the keyboard, and all that inherits it is
      // restyled: 392 ms with three parked tabs. With its own value, a parked
      // tab is where that stops (36 ms).
      ...(parked ? { "--kb-height": "0px" } : null),
    }),
    [baseStyle, painted, parked],
  );

  return (
    <VoiceSurfaceActivityBoundary active={active}>
      <div
        ref={paneRef}
        className="flex flex-col flex-1 min-h-0"
        style={combinedStyle}
        hidden={!active}
        inert={!active && (!deferInert || stepsWithTab)}
        onFocusCapture={deferInert ? (event) => {
          event.stopPropagation();
          (event.target as HTMLElement).blur();
        } : undefined}
        aria-hidden={!active || undefined}
        suppressHydrationWarning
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
            <div ref={spacerRef} data-app-shell-top-spacer="true" aria-hidden />
          ) : null}
          <div
            ref={contentRef}
            data-retained-tab-content=""
            data-app-shell-content={active ? "true" : undefined}
            className={contentClassName}
          >
            <RetainedTabActiveProvider active={active}>
              <Activity mode={painted ? "visible" : "hidden"}>
                <div data-retained-tab-sheet="" className="contents">
                <WorkspaceSurfaceErrorBoundary
                  surfaceId={`tab-${paneId}`}
                  surfaceLabel={SLOT_SURFACE_LABELS[paneId]}
                >
                  <Suspense
                    fallback={
                      <>
                        <RouteSuspenseFallback label={`Loading ${SLOT_SURFACE_LABELS[paneId]}`} />
                        <ScanPaneOnReveal />
                      </>
                    }
                  >
                    <Body />
                    <ScanPaneOnReveal />
                  </Suspense>
                </WorkspaceSurfaceErrorBoundary>
                </div>
              </Activity>
            </RetainedTabActiveProvider>
          </div>
        </div>
        {/* Always here: adding it would restyle the whole tab in the tap. */}
        <div
          data-retained-tab-shield=""
          className="absolute inset-0"
          style={{ zIndex: 2147483647, display: sliding ? "block" : "none" }}
        />
      </div>
    </VoiceSurfaceActivityBoundary>
  );
});

// Chat is the one tab that keeps the live address: it stops sharing location
// and gives up the message bar when the address is no longer its own.
// Keep changing chrome state local to the prompt, outside workspace props.
const NotificationDialogEnabled = createContext(false);
const ChatEntryContext = createContext<{ ownerId: string | null; returnTo: string | null }>({
  ownerId: null,
  returnTo: null,
});

function RetainedSlotNotification({ pathname }: { pathname: string }) {
  const active = useRetainedTabActive();
  const enabled = useContext(NotificationDialogEnabled);
  return active && enabled ? <OneNotificationPermissionDialog pathname={pathname} /> : null;
}

const RetainedChatSlotBody = memo(function RetainedChatSlotBody() {
  const { ownerId, returnTo } = useContext(ChatEntryContext);
  return (
    <OnboardingJourneyGuard>
      <RetainedSlotNotification pathname={ROUTES.HOME} />
      <VaultLockGuard>
        <PhoneMandateGuard>
          <ProtectedChatEntry key={ownerId ?? "anon"} returnTo={returnTo}>
            <NativeTestBeacon
              routeId="/"
              marker="native-route-home"
              authState="authenticated"
              dataState="loaded"
            />
            <AgentChatWorkspace retainedCanonicalRoot />
            <SandboxCutoverStatusPill />
          </ProtectedChatEntry>
        </PhoneMandateGuard>
      </VaultLockGuard>
    </OnboardingJourneyGuard>
  );
});

const RetainedDashboardSlotBody = memo(function RetainedDashboardSlotBody() {
  return (
    <OwnTabAddress pathname={ROUTES.ONE_HOME}>
    <OnboardingJourneyGuard>
      <RetainedSlotNotification pathname={ROUTES.ONE_HOME} />
      <LocationFunnelObserver />
      <VaultLockGuard>
        <LocationVaultUnlockedObserver />
        <PhoneMandateGuard>
          <OneHomePage />
        </PhoneMandateGuard>
      </VaultLockGuard>
    </OnboardingJourneyGuard>
    </OwnTabAddress>
  );
});

const RetainedConnectSlotBody = memo(function RetainedConnectSlotBody() {
  return (
    <OwnTabAddress pathname={ROUTES.CONNECT}>
    <OnboardingJourneyGuard>
      <RetainedSlotNotification pathname={ROUTES.CONNECT} />
      <LocationFunnelObserver />
      <VaultLockGuard>
        <LocationVaultUnlockedObserver />
        <PhoneMandateGuard>
          <ConnectPageClient />
        </PhoneMandateGuard>
      </VaultLockGuard>
    </OnboardingJourneyGuard>
    </OwnTabAddress>
  );
});

const RetainedFeedSlotBody = memo(function RetainedFeedSlotBody() {
  return (
    <OwnTabAddress pathname={ROUTES.ONE_FEED}>
    <OnboardingJourneyGuard>
      <RetainedSlotNotification pathname={ROUTES.ONE_FEED} />
      <LocationFunnelObserver />
      <VaultLockGuard>
        <LocationVaultUnlockedObserver />
        <PhoneMandateGuard>
          <FeedWithRecordDetail />
        </PhoneMandateGuard>
      </VaultLockGuard>
    </OnboardingJourneyGuard>
    </OwnTabAddress>
  );
});

type RetainedPrimaryTabDeckProps = {
  enabled: boolean;
  activeSlot: PrimaryRetainedTabSlot | null;
  ownerId?: string | null;
  chatReturnTo?: string | null;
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
  ownerId = null,
  chatReturnTo = null,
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

  // Both tabs move as one surface, so a switch never cuts. The tab that leaves
  // keeps its content until the slide is over, which also takes the cost of
  // putting it to sleep out of the tap.
  const deckRef = useRef<HTMLElement | null>(null);
  // A browser forgets the styles of all that sits in a box it does not display,
  // so the first tab opened after a full page was worked out from nothing. A box
  // that only skips its content keeps them. Inline and important: page-slide.ts
  // says why. Set in the commit itself, before a layout effect can read the page.
  useInsertionEffect(() => {
    const deck = deckRef.current;
    if (!deck || activeSlot !== null) return;
    deck.style.setProperty("display", "block", "important");
    deck.style.setProperty("content-visibility", "hidden", "important");
    return () => {
      deck.style.removeProperty("display");
      deck.style.removeProperty("content-visibility");
    };
  }, [activeSlot]);
  // Where the last slide stopped when another tab was tapped before it ended.
  const interruptedAtRef = useRef<{ slot: PrimaryRetainedTabSlot; percent: number } | null>(null);
  const [swap, setSwap] = useState<{
    active: PrimaryRetainedTabSlot | null;
    leaving: PrimaryRetainedTabSlot | null;
    suspended: PrimaryRetainedTabSlot | null;
  }>({ active: activeSlot, leaving: null, suspended: null });
  if (swap.active !== activeSlot) {
    setSwap({
      active: activeSlot,
      leaving: activeSlot && swap.active && tabsSlide() ? swap.active : null,
      suspended: activeSlot === null ? (swap.active ?? swap.suspended) : null,
    });
  }
  const leavingSlot = swap.active === activeSlot ? swap.leaving : null;
  const suspendedSlot = swap.active === activeSlot ? swap.suspended : null;
  // Under a full page nothing stays drawn, so going back draws one tab, not four.
  const [drawnSlots, setDrawnSlots] = useState<readonly PrimaryRetainedTabSlot[]>([]);
  if (activeSlot === null ? drawnSlots.length > 0 : tabsStayDrawn() && !drawnSlots.includes(activeSlot)) {
    setDrawnSlots(activeSlot === null ? [] : [...drawnSlots, activeSlot]);
  }

  // Before any layout effect, so the first header to measure already knows.
  const tabsOpen = enabled && activeSlot !== null;
  useInsertionEffect(() => {
    if (!tabsOpen) return;
    setTabsOpen(true);
    return () => setTabsOpen(false);
  }, [tabsOpen]);

  useLayoutEffect(() => {
    const interrupted = interruptedAtRef.current;
    interruptedAtRef.current = null;
    if (!leavingSlot || !activeSlot) return;
    const pane = (slot: PrimaryRetainedTabSlot) =>
      deckRef.current?.querySelector<HTMLElement>(`[data-retained-tab-pane="${slot}"]`);
    const arriving = pane(activeSlot);
    const departing = pane(leavingSlot);
    if (!arriving || !departing) return;
    const side = RETAINED_SLOT_INDEX[activeSlot] > RETAINED_SLOT_INDEX[leavingSlot] ? 1 : -1;
    const from = interrupted?.slot === leavingSlot ? interrupted.percent : 0;
    const departingAt = (progress: number) => from + (side * -100 - from) * progress;
    const arrivingAt = (progress: number) => departingAt(progress) + side * 100;
    const at = (percent: number) => `translate3d(${percent}%, 0, 0)`;
    // Each tab brings its own title along. Chat draws its title itself.
    const arrivingBar = liveTopBar();
    const departingBar = showKeptTopBar(ROUTE_BY_SLOT[leavingSlot]);
    const release = () => {
      for (const element of [arriving, departing, arrivingBar]) element?.style.removeProperty("transform");
      departingBar?.remove();
    };
    const moves = (elements: (HTMLElement | null)[], where: (progress: number) => number) =>
      elements.flatMap((element) => element
        ? [{ element, property: "transform" as const, format: (progress: number) => at(where(progress)) }]
        : []);
    let cancelSleep: (() => void) | null = null;
    const spring = runCompositorSpring({
      tracks: [
        ...moves([arriving, arrivingBar], arrivingAt),
        ...moves([departing, departingBar], departingAt),
      ],
      from: 0,
      to: 1,
      options: { ...SPRING_PRESETS.routePush, restDelta: 0.001, restSpeed: 0.01 },
      onComplete: () => {
        arriving.style.removeProperty("transform");
        arrivingBar?.style.removeProperty("transform");
        departingBar?.remove();
        cancelSleep = afterMotion(() => startTransition(() => {
          setSwap((current) => current.leaving === leavingSlot ? { ...current, leaving: null } : current);
        }));
      },
    });
    return () => {
      const state = spring.getState();
      if (state.running) {
        interruptedAtRef.current = { slot: activeSlot, percent: arrivingAt(state.value) };
      }
      spring.cancel();
      cancelSleep?.();
      release();
    };
  }, [activeSlot, leavingSlot]);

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
        if (pointerActiveRef.current || isMotionActive()) {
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

  // The other tabs are drawn one at a time, at rest, before their first visit.
  const nextToDraw = activeSlot === null || !tabsStayDrawn() ? undefined
    : PREWARM_ORDER.find((slot) => effectiveWarmed[slot] && !drawnSlots.includes(slot));
  useEffect(() => {
    if (!nextToDraw) return;
    let cancelMotion: (() => void) | null = null;
    let timer = 0;
    const wait = () => { timer = window.setTimeout(() => {
      cancelMotion = afterMotion(() => {
        // afterMotion stops waiting after a moment, even in the middle of a slide.
        if (isMotionActive() || pointerActiveRef.current || document.visibilityState === "hidden") return wait();
        startTransition(() => setDrawnSlots((slots) => slots.includes(nextToDraw) ? slots : [...slots, nextToDraw]));
      });
    }, DRAW_AHEAD_QUIET_MS); };
    wait();
    return () => { window.clearTimeout(timer); cancelMotion?.(); };
  // Every tab change starts the wait again.
  }, [activeSlot, nextToDraw]);

  const chatEntry = useMemo(
    () => ({
      ownerId,
      returnTo: activeSlot === "chat" ? chatReturnTo : null,
    }),
    [activeSlot, chatReturnTo, ownerId],
  );

  if (!enabled) return null;

  return (
    <NotificationDialogEnabled.Provider value={showNotificationPermissionDialog}>
      <ChatEntryContext.Provider value={chatEntry}>
        <RetainedDeckMain
        ref={deckRef}
        hidden={activeSlot === null}
        data-retained-tab-deck=""
        className="relative min-h-0 overflow-hidden"
        style={{ flex: activeSlot === null ? "0 0 0px" : "1 1 0%" }}
      >
        {effectiveWarmed.chat ? (
          <RetainedTabSlotPane
            paneId="chat"
            active={activeSlot === "chat"}
            leaving={leavingSlot === "chat"}
            drawn={drawnSlots.includes("chat")}
            deferInertUnderDeck={activeSlot === null && suspendedSlot === "chat"}
            resolveGlideDirection={resolveGlideDirection}
            baseStyle={CHAT_SLOT_CONTAIN_STYLE}
            scrollMode="fullscreen-flow"
            scrollClassName="flex-1 overflow-hidden relative z-10 min-h-0 flex flex-col h-full"
            contentClassName="min-h-0 h-full flex-1 flex flex-col"
            Body={RetainedChatSlotBody}
          />
        ) : null}

        {effectiveWarmed.dashboard ? (
          <RetainedTabSlotPane
            paneId="dashboard"
            active={activeSlot === "dashboard"}
            leaving={leavingSlot === "dashboard"}
            drawn={drawnSlots.includes("dashboard")}
            deferInertUnderDeck={activeSlot === null && suspendedSlot === "dashboard"}
            resolveGlideDirection={resolveGlideDirection}
            baseStyle={STANDARD_ONE_SLOT_STYLE}
            scrollMode="standard"
            scrollClassName="flex-1 overflow-y-auto overflow-x-hidden overscroll-x-none touch-pan-y pb-[var(--app-scroll-bottom-pad,var(--app-bottom-content-clearance))] relative z-10 min-h-0"
            withTopSpacer
            contentClassName="min-h-0"
            Body={RetainedDashboardSlotBody}
          />
        ) : null}

        {effectiveWarmed.connect ? (
          <RetainedTabSlotPane
            paneId="connect"
            active={activeSlot === "connect"}
            leaving={leavingSlot === "connect"}
            drawn={drawnSlots.includes("connect")}
            deferInertUnderDeck={activeSlot === null && suspendedSlot === "connect"}
            resolveGlideDirection={resolveGlideDirection}
            baseStyle={STANDARD_ONE_SLOT_STYLE}
            scrollMode="standard"
            scrollClassName="flex-1 overflow-y-auto overflow-x-hidden overscroll-x-none touch-pan-y pb-[var(--app-scroll-bottom-pad,var(--app-bottom-content-clearance))] relative z-10 min-h-0"
            withTopSpacer
            contentClassName="min-h-0"
            Body={RetainedConnectSlotBody}
          />
        ) : null}

        {effectiveWarmed.feed ? (
          <RetainedTabSlotPane
            paneId="feed"
            active={activeSlot === "feed"}
            leaving={leavingSlot === "feed"}
            drawn={drawnSlots.includes("feed")}
            deferInertUnderDeck={activeSlot === null && suspendedSlot === "feed"}
            resolveGlideDirection={resolveGlideDirection}
            baseStyle={STANDARD_ONE_SLOT_STYLE}
            scrollMode="standard"
            scrollClassName="flex-1 overflow-y-auto overflow-x-hidden overscroll-x-none touch-pan-y pb-[var(--app-scroll-bottom-pad,var(--app-bottom-content-clearance))] relative z-10 min-h-0"
            withTopSpacer
            contentClassName="min-h-0"
            Body={RetainedFeedSlotBody}
          />
        ) : null}
        <div data-top-bar-travel="" className="contents" />
        </RetainedDeckMain>
      </ChatEntryContext.Provider>
    </NotificationDialogEnabled.Provider>
  );
});
