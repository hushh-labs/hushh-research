"use client";

/**
 * Unified Top Shell
 *
 * Single fixed component that owns the entire top chrome:
 *   1. Capacitor safe-area inset (notch / Dynamic Island)
 *   2. Header row  –  actor title · actions
 *   3. Optional route-owned contextual tab row
 *
 * One continuous solid top surface (no fade band) covers the signed-in
 * shell so page content scrolls cleanly underneath.
 *
 * All sizing uses CSS custom properties from globals.css
 * (--top-inset, --top-bar-h, --top-tabs-total, --top-glass-h, etc.)
 * so the layout works identically on web and native with zero
 * Capacitor.isNativePlatform() checks — env(safe-area-inset-top)
 * evaluates correctly in both environments.
 */
import { useCallback, useEffect, useMemo, useRef, useState, memo } from "react";
import { afterMotion, isMotionActive } from "@hushh/morphy/physics/motion-activity";
import { stripTransientOverlaySearchString } from "@/lib/navigation/route-query-without-overlays";
import { TopBarRouteAccessoryHost } from "./top-bar-route-accessory";
import {
  resolveTopShellFrameMaxWidth,
  TopBarRouteExtensionHost,
  useActiveTopBarRouteExtensionWidth,
} from "./top-bar-route-extension";
import { visitFeedSearchRoute } from "@/lib/feed/feed-search-memory";
import { OnboardingRouteActions } from "@/components/onboarding/onboarding-route-actions";
import { useNativePresentationRegions } from "@/lib/capacitor/native-presentation-regions";
import {
  BriefcaseBusiness,
  Code2,
  AccentedKeyIcon,
  LayoutDashboard,
  type LucideIcon,
  Loader2,
  UserRound,
} from "@/components/icons";
import {
  CaretDownIcon as ChevronDown,
  CaretRightIcon as ChevronRight,
  CheckIcon as Check,
} from "@/components/icons";
import { cn } from "@/lib/utils";
import { hasPlainTopTitle } from "@/lib/agent/agent-edge-state";
import { OneAgentWake } from "@/components/dashboard/one-agent-presence";
import { usePathname, useSearchParams } from "next/navigation";
import {
  APP_SHELL_FRAME_CLASSNAME,
} from "@/components/app-ui/app-page-shell";
import { HushhMark } from "@hushh/morphy/ui/hushh-mark";
import { Icon } from "@hushh/morphy/ui";
import { OpenProfileAction } from "@/components/app-ui/open-profile-action";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { nativeFeedbackToast as toast } from "@/lib/capacitor/native-feedback";
import { useAuth } from "@/hooks/use-auth";
import { useEffectiveAvatarUrl } from "@/hooks/use-effective-avatar-url";
import { useSessionChromeSuppressed } from "@/lib/auth/use-session-chrome-suppression";
import { useVault } from "@/lib/vault/vault-context";
import { VaultUnlockDialog } from "@/components/vault/vault-unlock-dialog";
import { VaultService } from "@/lib/services/vault-service";
import { getKaiChromeState } from "@/lib/navigation/finance-chrome-state";
import {
  isOneSetupSurfaceRoute,
  KAI_MARKET_PATH,
  ROUTES,
} from "@/lib/navigation/routes";

import { getAgentSection } from "@/lib/navigation/agent-sections";
import type { TopShellRouteModel } from "@/components/app-ui/top-shell-metrics";
import { TopShellTabs } from "@/components/app-ui/top-shell-tabs";
import { AmbientChromeMask } from "@/components/app-ui/ambient-chrome-mask";
import { NativeShellBack } from "@/components/app-ui/native-shell-back";
import { usePersonaState } from "@/lib/persona/persona-context";
import { useKaiSession } from "@/lib/stores/finance-session-store";
import type { Persona } from "@/lib/services/ria-service";
import {
  resolveTopShellBreadcrumb,
  showsTopShellBackArrow,
  resolveTopShellTitleSlot,
  type TopShellBreadcrumbConfig,
  type TopShellBreadcrumbItem,
} from "@/lib/navigation/top-shell-breadcrumbs";
import {
  getConnectedSystemPresentationLabel,
  subscribeConnectedSystemPresentation,
} from "@/lib/navigation/connected-system-presentation";
import { navigateTopShellBack } from "@/lib/navigation/top-shell-back";
import { OneSetupCompletionHintService } from "@/lib/services/one-setup-completion-hint-service";
import { PreVaultUserStateService } from "@/lib/services/pre-vault-user-state-service";
import {
  ShellActionSurface,
  SHELL_ICON_BUTTON_CLASSNAME,
  SHELL_PILL_TRIGGER_CLASSNAME,
} from "@/components/app-ui/shell-action-surface";
import { trackEvent } from "@/lib/observability/client";
import {
  resolveGrowthEntrySurface,
  trackGrowthFunnelStepCompleted,
} from "@/lib/observability/growth";
import { requestInternalAppNavigation } from "@/lib/utils/browser-navigation";
import {
  resolveInitialTopChromeProgress,
  resolveTopChromeScrollProgress,
} from "@/lib/navigation/top-chrome-scroll-progress";

/* ── Re-exports (backward compat) ─────────────────────────────────── */
export {
  resolveTopShellHeight,
  resolveTopShellMetrics,
  shouldHideTopShell,
  shouldShowKaiTabsInTopShell,
  type TopShellMetrics,
} from "@/components/app-ui/top-shell-metrics";

/* ── Constants ─────────────────────────────────────────────────────── */
export const TOP_SHELL_ICON_BUTTON_CLASSNAME = SHELL_ICON_BUTTON_CLASSNAME;
const TOP_SHELL_TITLE_PILL_CLASSNAME = cn(SHELL_PILL_TRIGGER_CLASSNAME, "text-base");

/* ── Stubs (kept for import stability) ─────────────────────────────── */
export function TopBarBackground() {
  return null;
}
export function StatusBarBlur() {
  return null;
}
export function TopAppBarSpacer() {
  return null;
}

/* ── Helpers ───────────────────────────────────────────────────────── */
function getTopBarTitle(
  pathname: string,
  primaryHeaderOutOfView: boolean = false,
): {
  label: string;
  icon?: LucideIcon;
  interactive: boolean;
} | null {
  if (
    pathname === ROUTES.ONE_SETUP ||
    pathname.startsWith(`${ROUTES.ONE_SETUP}/`)
  ) {
    return null;
  }

  if (
    pathname === ROUTES.RIA_ONBOARDING ||
    pathname.startsWith(`${ROUTES.RIA_ONBOARDING}/`)
  ) {
    return null;
  }

  const isRiaShellRoute =
    pathname === ROUTES.RIA_HOME || pathname.startsWith(`${ROUTES.RIA_HOME}/`);
  if (isRiaShellRoute) {
    return null;
  }

  if (primaryHeaderOutOfView) {
    const scrolledRouteTitle = getScrolledRouteTitle(pathname);
    if (scrolledRouteTitle) {
      return scrolledRouteTitle;
    }
  }

  if (primaryHeaderOutOfView) {
    if (
      pathname === KAI_MARKET_PATH ||
      pathname === ROUTES.LEGACY_KAI_HOME ||
      pathname === ROUTES.MARKETPLACE
    ) {
      return null;
    }
  }

  const isPersonaShellRoute =
    pathname === KAI_MARKET_PATH ||
    pathname.startsWith(`${KAI_MARKET_PATH}/`) ||
    pathname.startsWith(ROUTES.LEGACY_KAI_HOME) ||
    pathname.startsWith(ROUTES.MARKETPLACE) ||
    pathname.startsWith(ROUTES.CONSENTS) ||
    pathname.startsWith(ROUTES.LEGACY_CONSENTS);

  if (isPersonaShellRoute) {
    return null;
  }
  return null;
}

function isProfileTopBarRoute(pathname: string): boolean {
  const normalized = normalizeTopBarPathname(pathname);
  return (
    normalized === ROUTES.PROFILE || normalized.startsWith(`${ROUTES.PROFILE}/`)
  );
}

function isPersonaSwitchTopBarRoute(pathname: string): boolean {
  const normalized = normalizeTopBarPathname(pathname);
  return (
    normalized === KAI_MARKET_PATH ||
    normalized.startsWith(`${KAI_MARKET_PATH}/`)
  );
}

function normalizeTopBarPathname(pathname: string): string {
  const base = pathname.split(/[?#]/, 1)[0]?.trim() || "/";
  if (base === "/") return base;
  const withSlash = base.startsWith("/") ? base : `/${base}`;
  return withSlash.endsWith("/") ? withSlash.slice(0, -1) : withSlash;
}

function roleSwitcherLabel(activePersona: Persona): string {
  return activePersona === "ria" ? "Advisor" : "Investor";
}

function roleSwitcherIcon(activePersona: Persona): LucideIcon {
  return activePersona === "ria" ? BriefcaseBusiness : UserRound;
}

function resolveCommonRouteBreadcrumb(
  pathname: string,
  lastAgentSectionId: string | null,
): TopShellBreadcrumbConfig | null {
  const section = getAgentSection(lastAgentSectionId);
  const backHref = section?.href ?? ROUTES.ONE_HOME;
  const parentLabel = section?.label ?? "Dashboard";

  if (pathname === ROUTES.PROFILE) {
    return {
      backHref,
      width: "profile",
      align: "center",
      items: [{ label: parentLabel, href: backHref }],
    };
  }

  if (pathname === ROUTES.MARKETPLACE) {
    return {
      backHref,
      width: "profile",
      align: "center",
      items: [{ label: parentLabel, href: backHref }, { label: "Connect" }],
    };
  }

  return null;
}

function getScrolledRouteTitle(pathname: string): {
  label: string;
  icon?: LucideIcon;
  interactive: boolean;
} | null {
  if (pathname === ROUTES.DEVELOPERS) {
    return { label: "Developers", icon: Code2, interactive: false as const };
  }
  if (pathname === ROUTES.HOME) {
    return {
      label: "One",
      icon: LayoutDashboard,
      interactive: false as const,
    };
  }
  if (pathname === ROUTES.ONE_HOME) {
    return {
      label: "Dashboard",
      icon: LayoutDashboard,
      interactive: false as const,
    };
  }
  if (isProfileTopBarRoute(pathname)) {
    return {
      label: "Profile",
      icon: UserRound,
      interactive: true as const,
    };
  }
  // Nested routes (Mail, Memory, Connected Systems, Consent Center, KYC, the
  // Finance tabs) are not listed: they always resolve a breadcrumb trail, and
  // resolveTopShellTitleSlot keeps that trail in place of any chip.
  return null;
}

function routeForPersona(params: {
  persona: Persona;
  lastKaiPath: string;
  lastRiaPath: string;
  riaEntryRoute: string;
}) {
  if (params.persona !== "ria") {
    return params.lastKaiPath || ROUTES.KAI_HOME;
  }
  // Defensive: never re-enter the onboarding wizard from a stale lastRiaPath —
  // let riaEntryRoute (switch → RIA_PROFILE, else onboarding) decide. Pairs with the
  // navbar guard that stops recording /ria/onboarding as lastRiaPath.
  const lastRiaPath =
    params.lastRiaPath === ROUTES.RIA_ONBOARDING ||
    params.lastRiaPath.startsWith(`${ROUTES.RIA_ONBOARDING}/`)
      ? ""
      : params.lastRiaPath;
  return lastRiaPath || params.riaEntryRoute;
}

function readTopShellReservedHeight(): number {
  if (typeof window === "undefined") return 0;
  // Route shell variables intentionally contain `calc(...)` expressions. A
  // custom property preserves that expression verbatim, so `parseFloat` would
  // return NaN on device and make the compact-tab threshold fall through to
  // zero. Measure the resolved fixed shell instead: it includes the actual
  // iOS safe area and the active tab row.
  const shell = document.querySelector<HTMLElement>(
    '[data-testid="app-top-shell-layout"]',
  );
  const measuredHeight = shell?.getBoundingClientRect().height ?? 0;
  return Number.isFinite(measuredHeight) && measuredHeight > 0
    ? measuredHeight
    : 0;
}

const PRIMARY_HEADER = '[data-slot="page-header"][data-page-primary="true"]';
const HEADER_TARGETS = PRIMARY_HEADER + ", [data-top-chrome-collapse-consumer]";

// React Activity keeps the other panes mounted. Their content cannot move
// the active header. Only a root change or newly mounted chrome needs a scan.
export function needsHeaderRefresh(
  records: MutationRecord[],
  scrollRoot: HTMLElement | null,
  header: HTMLElement | null,
): boolean {
  if (!scrollRoot?.isConnected || (header && !header.isConnected)) return true;
  return records.some(({ target, type, addedNodes }) => {
    if (type === "attributes") return true;
    if (target instanceof Element && target.closest("[data-app-top-bar]")) {
      for (const node of addedNodes) {
        if (node instanceof Element && (node.matches(HEADER_TARGETS) || node.querySelector(HEADER_TARGETS))) {
          return true;
        }
      }
      return false;
    }
    if (!(target instanceof Element) || !target.closest("[data-retained-tab-pane]")) return true;
    if (!scrollRoot.contains(target)) return false;
    for (const node of addedNodes) {
      if (node instanceof Element && (node.matches(HEADER_TARGETS) || node.querySelector(HEADER_TARGETS))) {
        return true;
      }
    }
    return false;
  });
}

function isPrimaryHeaderOutOfView(header: HTMLElement | null): boolean {
  if (!header) return false;
  return header.getBoundingClientRect().bottom <= readTopShellReservedHeight();
}

/* ── TopShellBreadcrumbTrail ───────────────────────────────────────── */
/**
 * Renders immediate context beside the back arrow: at most the parent and the
 * current, non-interactive page. The parent remains tappable while the back
 * arrow still owns single-step history navigation. Keeping older ancestors out
 * of this compact row prevents a deep route from becoming a trail of truncated
 * fragments. Uses currentColor so it tracks the ambient top-surface tone.
 */
function TopShellBreadcrumbTrail({
  items,
}: {
  items: TopShellBreadcrumbItem[];
}) {
  if (!items.length) return null;
  const hasParent = items.length > 1;
  return (
    <nav
      aria-label="Breadcrumb"
      data-testid="top-app-bar-breadcrumb-trail"
      data-top-bar-heading=""
      className="ui-text-navigation-title top-shell-ambient-ink pointer-events-auto flex min-w-0 items-center gap-1 text-current"
    >
      {items.map((item, index) => {
        const isLast = index === items.length - 1;
        return (
          <span
            key={`${item.label}-${index}`}
            className={cn(
              "flex items-center gap-1",
              isLast && hasParent
                ? "min-w-0 flex-1"
                : "shrink-0 whitespace-nowrap",
            )}
          >
            {index > 0 ? (
              <ChevronRight
                className="mx-0.5 h-3.5 w-3.5 shrink-0 text-[color:var(--app-tertiary-label)]"
                aria-hidden
              />
            ) : null}
            {item.href && !isLast ? (
              <button
                type="button"
                className="max-w-[9rem] shrink-0 truncate whitespace-nowrap text-[color:var(--app-secondary-label)] transition-colors hover:text-current"
                onClick={() =>
                  requestInternalAppNavigation({
                    href: item.href!,
                    scroll: false,
                    source: "back",
                    transitionMode: "full",
                  })
                }
              >
                {item.label}
              </button>
            ) : (
              <span
                className={cn(
                  isLast
                    ? hasParent
                      ? "min-w-0 truncate font-semibold text-current"
                      : "min-w-0 shrink-0 font-semibold text-current"
                    : "max-w-[9rem] shrink-0 truncate whitespace-nowrap text-[color:var(--app-secondary-label)]",
                )}
                aria-current={isLast ? "page" : undefined}
              >
                {item.label}
              </span>
            )}
          </span>
        );
      })}
    </nav>
  );
}

/* ── AppTopShell ───────────────────────────────────────────────────── */
export interface AppTopShellProps {
  className?: string;
  model: TopShellRouteModel;
}

export function AppTopShell(props: AppTopShellProps) {
  return <MemoizedAppTopShell {...props} />;
}

const MemoizedAppTopShell = memo(function AppTopShellInner({ className, model }: AppTopShellProps) {
  const rawSearchParams = useSearchParams();
  const overlayFreeSearchString = stripTransientOverlaySearchString(rawSearchParams);
  const searchParams = useMemo(
    () => new URLSearchParams(overlayFreeSearchString),
    [overlayFreeSearchString],
  );
  const { isAuthenticated, user, userId, loading: authLoading, sessionVerificationRequired } = useAuth();
  const { isVaultUnlocked } = useVault();
  const { activePersona, riaCapability, riaEntryRoute, switchPersona } =
    usePersonaState();
  const pathname = usePathname();
  useEffect(()=>{if(pathname)visitFeedSearchRoute(pathname);},[pathname]);
  // The top bar is suppressed on every setup surface, so its avatar must not
  // spend a pool connection fetching an image nobody is looking at while a
  // first-run person waits on the gate. It still renders from cache, and
  // `PhoneMandateGuard` fetches the same identity below the gate.
  const chromeSuppressed = useSessionChromeSuppressed();
  const effectiveAvatarUrl = useEffectiveAvatarUrl({
    fetchWhenCold: !isOneSetupSurfaceRoute(pathname ?? "") && !chromeSuppressed,
  });
  const normalizedPathname = useMemo(
    () =>
      model.mode === "hidden"
        ? normalizeTopBarPathname(pathname)
        : model.navigation.pathname,
    [model, pathname],
  );
  const connectedSystemId = useMemo(() => {
    const detailPrefix = `${ROUTES.CONNECTED_SYSTEMS}/`;
    if (normalizedPathname.startsWith(detailPrefix)) {
      const segment =
        normalizedPathname.slice(detailPrefix.length).split("/", 1)[0] || "";
      try {
        return decodeURIComponent(segment);
      } catch {
        return segment;
      }
    }
    return normalizedPathname === ROUTES.CONNECTED_SYSTEMS
      ? searchParams?.get("system") || ""
      : "";
  }, [normalizedPathname, searchParams]);
  const [connectedSystemLabel, setConnectedSystemLabel] = useState<
    string | null
  >(() => getConnectedSystemPresentationLabel(connectedSystemId));
  useEffect(() => {
    setConnectedSystemLabel(
      getConnectedSystemPresentationLabel(connectedSystemId),
    );
    return subscribeConnectedSystemPresentation((presentation) => {
      if (presentation.systemId === connectedSystemId) {
        setConnectedSystemLabel(presentation.label);
      }
    });
  }, [connectedSystemId]);
  const lastAgentSectionId = useKaiSession((s) => s.lastAgentSectionId);
  const lastKaiPath = useKaiSession((s) => s.lastKaiPath);
  const lastRiaPath = useKaiSession((s) => s.lastRiaPath);
  const topShellBreadcrumb = useMemo(() => {
    // Once onboarding is dismissed, back-navigation from any product/agent
    // surface must never retrace into the setup funnel. Re-read on every
    // navigation (pathname change) so a freshly-resolved user is honored.
    const setupDismissed = Boolean(
      userId &&
      (OneSetupCompletionHintService.isResolved(userId) ||
        PreVaultUserStateService.getCachedBootstrapState(userId)
          ?.setupCompleted === true),
    );
    return (
      resolveTopShellBreadcrumb(normalizedPathname, searchParams, {
        setupDismissed,
        connectedSystemLabel,
      }) ?? resolveCommonRouteBreadcrumb(normalizedPathname, lastAgentSectionId)
    );
  }, [
    connectedSystemLabel,
    lastAgentSectionId,
    normalizedPathname,
    searchParams,
    userId,
  ]);
  const chromeState = useMemo(
    () => getKaiChromeState(normalizedPathname),
    [normalizedPathname],
  );
  const showOnboardingActions = chromeState.useOnboardingChrome;
  const hideChrome = model.mode === "hidden";
  const [hasVault, setHasVault] = useState<boolean | null>(() => {
    if (!isAuthenticated || !userId) return null;
    if (isVaultUnlocked) return true;
    return VaultService.peekVaultPresence(userId);
  });
  const [vaultUnlockOpen, setVaultUnlockOpen] = useState(false);

  const [primaryHeaderOutOfView, setPrimaryHeaderOutOfView] = useState(false);
  const [topChromeFullyCollapsed, setTopChromeFullyCollapsed] = useState(false);
  // A route-owned tab row stays as the compact navigation anchor once the
  // shared top row has fully collapsed. The page heading still independently
  // owns title handoff, but it must not prevent an upward gesture from
  // restoring back, activity, and profile actions while mid-page.
  const tabsOnlyChrome =
    model.mode === "bar-with-tabs" && topChromeFullyCollapsed;

  /**
   * Whether this screen needs persistent navigation chrome. Setup keeps its
   * breadcrumb and menu visible even when its back arrow is hidden.
   *
   * Read inside the scroll handler, so it is a ref rather than a dependency —
   * re-subscribing the scroll listener on every breadcrumb change would undo
   * the measured-scroll-progress state the handler accumulates.
   */
  const hasBackControlRef = useRef(false);
  hasBackControlRef.current = Boolean(
    (topShellBreadcrumb && !topShellBreadcrumb.hideBack) ||
    normalizedPathname === ROUTES.ONE_SETUP ||
    normalizedPathname.startsWith(`${ROUTES.ONE_SETUP}/`),
  );
  const isOneDashboardRef = useRef(false);
  isOneDashboardRef.current = normalizedPathname === ROUTES.ONE_HOME;
  const measuresPrimaryHeaderRef = useRef(false);
  // A breadcrumb or an explicitly suppressed fallback owns the title at every
  // scroll position. Measuring its page heading cannot change that output.
  measuresPrimaryHeaderRef.current =
    !topShellBreadcrumb?.suppressFallbackTitle &&
    resolveTopShellTitleSlot(topShellBreadcrumb, null).kind === "none";

  useEffect(() => {
    if (typeof window === "undefined") return;

    let scrollRoot = document.querySelector<HTMLElement>(
      '[data-app-scroll-root="true"]',
    );
    let header: HTMLElement | null = null;
    const findHeader = () => (scrollRoot?.closest("[data-retained-tab-pane]") ?? document)
      .querySelector<HTMLElement>(PRIMARY_HEADER);
    let attachedScrollRoot: HTMLElement | null = null;
    let pageObserver: MutationObserver | null = null;
    let refreshFrame: number | null = null;
    let initialRefreshFrame: number | null = null;
    let cancelMotionWait: (() => void) | null = null;
    let retryTimer = 0;
    let headerRetryCount = 0;
    let lastScrollY: number | null = null;
    let topChromeProgress = 0;
    let barRow: HTMLElement | null = null;
    // Last values actually written. `--top-chrome-collapse-px` feeds
    // `--top-shell-live-height` / `--top-shell-mask-solid-height`, which route
    // content consumes for layout — so rewriting an unchanged or default rest
    // value invalidates layout for the whole document. CSS already defaults
    // both tokens to 0 / 0px, so rest starts clean with zero writes.
    let lastWrittenProgress: string = "0";
    let lastWrittenCollapsePx: string = "0px";
    // Per-frame writes go to the elements that read the collapse (the top
    // shell, the top mask, registered sticky headers), never to <html>: a
    // custom-property write on the root recomputes style for the whole
    // document on every scroll frame. <html> receives the settled value once
    // the scroll has been quiet for a beat, for anything unregistered
    // (anchor scroll margins, desktop rails).
    let consumers: HTMLElement[] = [];
    let rootWriteTimer = 0;
    const ROOT_SETTLE_MS = 160;
    const collectConsumers = () => {
      consumers = Array.from(
        document.querySelectorAll<HTMLElement>(
          '[data-testid="app-top-shell-layout"], .ambient-chrome-mask--top, [data-top-chrome-collapse-consumer]',
        ),
      );
    };
    const writeCollapse = (target: HTMLElement | CSSStyleDeclaration, progress: string, collapsePx: string) => {
      const style = target instanceof HTMLElement ? target.style : target;
      const currentProgress = style.getPropertyValue("--top-chrome-progress");
      if (progress === "0") {
        if (currentProgress && currentProgress !== "0") {
          style.removeProperty("--top-chrome-progress");
        }
      } else if (currentProgress !== progress) {
        style.setProperty("--top-chrome-progress", progress);
      }
      const currentCollapsePx = style.getPropertyValue("--top-chrome-collapse-px");
      if (collapsePx === "0px") {
        if (currentCollapsePx && currentCollapsePx !== "0px") {
          style.removeProperty("--top-chrome-collapse-px");
        }
      } else if (currentCollapsePx !== collapsePx) {
        style.setProperty("--top-chrome-collapse-px", collapsePx);
      }
    };
    const scheduleRootWrite = () => {
      window.clearTimeout(rootWriteTimer);
      if (consumers.some((element) => element.isConnected)) {
        return;
      }
      rootWriteTimer = window.setTimeout(() => {
        rootWriteTimer = 0;
        if (!consumers.some((element) => element.isConnected)) {
          writeCollapse(document.documentElement, lastWrittenProgress, lastWrittenCollapsePx);
        }
      }, ROOT_SETTLE_MS);
    };
    // Routes with no primary page header (e.g. an immersive full-bleed
    // layout) never satisfy this query, so retrying must stop eventually.
    // 10 tries (~1.5s) is generous for a late-mounting header while still
    // giving up cleanly for routes that will never have one.
    const MAX_HEADER_RETRIES = 10;
    // Ceiling on how often a DOM mutation may re-measure the chrome. A live map
    // mutates the DOM every frame, and measuring at that rate is what pinned the
    // main thread; 250ms keeps reflow-driven title handoff correct at ~1/15th
    // the cost, and is imperceptible for a change the user did not initiate.
    const MUTATION_RECHECK_MS = 250;
    let lastMutationCheckAt = 0;

    const updateHeaderVisibility = () => {
      const scrollY = scrollRoot?.scrollTop ?? window.scrollY ?? 0;
      topChromeProgress =
        lastScrollY === null
          ? resolveInitialTopChromeProgress(scrollY)
          : resolveTopChromeScrollProgress({
              progress: topChromeProgress,
              previousY: lastScrollY,
              nextY: scrollY,
            });
      lastScrollY = scrollY;
      // A screen that has a back arrow does not collapse its bar.
      //
      // The collapse clips this row away: measured on a 393px viewport, the
      // back control stops being the element under its own coordinates once
      // progress passes ~0.75, and at full collapse the row is behind
      // `overflow: hidden` at opacity 0. Reclaiming that strip is a fair
      // trade against a page title. It is not a fair trade against the only
      // way off the screen — Location deliberately draws no in-content back
      // control, so a collapsed bar there leaves nothing to press, which is
      // exactly how "I keep tapping the top and nothing happens" happened.
      // Desktop dashboard navigation stays visible when a shorter viewport
      // needs to scroll. Mobile retains its existing space-saving collapse.
      if (
        hasBackControlRef.current ||
        (isOneDashboardRef.current && window.matchMedia("(min-width: 768px)").matches)
      ) {
        topChromeProgress = 0;
      }
      if (!barRow?.isConnected) {
        barRow = document.querySelector<HTMLElement>(
          '[data-testid="top-app-bar-row"]',
        );
      }
      // Every layout read happens before any write, so a scroll event never
      // forces a synchronous layout of its own.
      const rowHeight = topChromeProgress === 0 ? 0 : barRow?.getBoundingClientRect().height ?? 0;
      const outOfView = measuresPrimaryHeaderRef.current && isPrimaryHeaderOutOfView(header);
      const nextProgress = String(topChromeProgress);
      const nextCollapsePx = `${Math.max(0, rowHeight * topChromeProgress)}px`;
      if (consumers.length === 0 || consumers.some((element) => !element.isConnected)) {
        collectConsumers();
      }
      // Newly mounted consumers receive the measured value after all layout reads.
      for (const element of consumers) {
        writeCollapse(element, nextProgress, nextCollapsePx);
      }
      if (nextProgress !== lastWrittenProgress || nextCollapsePx !== lastWrittenCollapsePx) {
        lastWrittenProgress = nextProgress;
        lastWrittenCollapsePx = nextCollapsePx;
        scheduleRootWrite();
      }
      const fullyCollapsed = topChromeProgress >= 0.999;
      setTopChromeFullyCollapsed((current) =>
        current === fullyCollapsed ? current : fullyCollapsed,
      );
      setPrimaryHeaderOutOfView((current) =>
        current === outOfView ? current : outOfView,
      );
    };

    const cancelInitialRefresh = () => {
      if (initialRefreshFrame !== null) {
        window.cancelAnimationFrame(initialRefreshFrame);
        initialRefreshFrame = null;
      }
      cancelMotionWait?.();
      cancelMotionWait = null;
    };

    const handleScrollOrResize = () => {
      cancelInitialRefresh();
      if (!header?.isConnected) {
        header = findHeader();
      }
      updateHeaderVisibility();
    };

    const detachListeners = () => {
      attachedScrollRoot?.removeEventListener("scroll", handleScrollOrResize);
      window.removeEventListener("scroll", handleScrollOrResize);
      window.removeEventListener("resize", handleScrollOrResize);
      attachedScrollRoot = null;
    };

    const refreshHeader = () => {
      header = findHeader();
      collectConsumers();
      updateHeaderVisibility();
    };

    // Mutation-driven path ONLY. Its single job is to notice a primary page
    // header that mounted late or was swapped — which is how a query-only flow
    // switch behaves here: `/one/location?action=…` keeps the pathname, so the
    // effect never re-runs when PageHeader is replaced by a flow's
    // TaskFlowHeader.
    //
    // This must stay O(1) when nothing relevant changed. It used to run the
    // full `refreshHeader()` on EVERY mutation under the scroll root, once per
    // animation frame. On a surface that animates continuously — One Location
    // with a live map, whose marker glide and Google's own tile/attribution
    // updates mutate the DOM every frame — that was three document-wide
    // `querySelector`s and three `getBoundingClientRect()` forced reflows per
    // frame, each followed by a custom-property write on <html> that
    // invalidates layout for everything consuming `--top-shell-live-height`.
    // The main thread never got a clear slot, so a tap on the back arrow sat
    // queued behind the thrash instead of navigating.
    //
    // A swap is recomputed at once. Otherwise content can still reflow the
    // header out of view with no scroll and no resize, so that keeps being
    // tracked — at a fixed low rate rather than once per animation frame.
    // Re-querying is deliberately unbounded: a header appearing is itself a
    // mutation, and this is the only thing that notices the hub's PageHeader
    // returning when a flow closes. Because TaskFlowHeader does not mark itself
    // primary, `header` is legitimately null for the whole life of a flow
    // screen, so giving up on a retry budget would strand the hub with stale
    // header tracking on return.
    // The shell itself is stable, but the route Suspense boundary can replace
    // its scroll root when the fallback resolves. Watch the stable shell
    // parent so the scroll listener follows that replacement without making
    // the Profile/top chrome effect restart for every pathname change.
    const scheduleHeaderRefresh = (records: MutationRecord[]) => {
      if (refreshFrame !== null || !needsHeaderRefresh(records, scrollRoot, header)) return;
      refreshFrame = window.requestAnimationFrame(() => {
        refreshFrame = null;
        if (isMotionActive()) {
          scheduleInitialRefresh();
          return;
        }
        const nextScrollRoot = document.querySelector<HTMLElement>(
          '[data-app-scroll-root="true"]',
        );
        if (nextScrollRoot !== scrollRoot) {
          attach();
          return;
        }
        const previous = header;
        if (!header?.isConnected) {
          header = findHeader();
        }
        const now = Date.now();
        // Recompute on any identity change, including present -> null, so
        // `primaryHeaderOutOfView` cannot keep asserting a header that a flow
        // switch just unmounted.
        if (header === previous && now - lastMutationCheckAt < MUTATION_RECHECK_MS) {
          return;
        }
        lastMutationCheckAt = now;
        collectConsumers();
        updateHeaderVisibility();
      });
    };

    // Re-checks for a late-mounting header without touching the scroll
    // baseline or listeners. The old code called the full `attach()` here,
    // which reset `lastScrollY` to null on every retry; for a route with no
    // header at all (immersive full-bleed layouts) that ran forever, forcing
    // every scroll update back onto the "initial absolute position" snap
    // instead of the smooth "follow the gesture" delta path. That could pin
    // the shared top bar collapsed with no way to scroll it back into view.
    const retryFindHeader = () => {
      if (retryTimer || headerRetryCount >= MAX_HEADER_RETRIES) return;
      retryTimer = window.setTimeout(() => {
        retryTimer = 0;
        headerRetryCount += 1;
        refreshHeader();
        if (!header) retryFindHeader();
      }, 150);
    };

    // Defer initial layout reads (`scrollTop`, `getBoundingClientRect`) off
    // the React commit task when AppTopShell mounts (e.g., Back from Chat
    // while a retained Activity pane is becoming visible). Reading geometry
    // synchronously inside `useEffect` forces a full-tree style/layout flush
    // on frame 1 before first paint.
    const scheduleInitialRefresh = () => {
      if (initialRefreshFrame !== null) return;
      if (isMotionActive()) {
        cancelMotionWait ??= afterMotion(() => {
          cancelMotionWait = null;
          scheduleInitialRefresh();
        });
        return;
      }
      initialRefreshFrame = window.requestAnimationFrame(() => {
        initialRefreshFrame = null;
        if (isMotionActive()) {
          scheduleInitialRefresh();
          return;
        }
        refreshHeader();
        window.clearTimeout(retryTimer);
        retryTimer = 0;
        if (!header && !scrollRoot?.closest("[data-retained-tab-pane]")) {
          retryFindHeader();
        }
      });
    };

    const attach = () => {
      detachListeners();
      cancelInitialRefresh();

      scrollRoot = document.querySelector<HTMLElement>(
        '[data-app-scroll-root="true"]',
      );
      lastScrollY = null;
      headerRetryCount = 0;
      attachedScrollRoot = scrollRoot;
      attachedScrollRoot?.addEventListener("scroll", handleScrollOrResize, {
        passive: true,
      });
      window.addEventListener("scroll", handleScrollOrResize, {
        passive: true,
      });
      window.addEventListener("resize", handleScrollOrResize);

      window.clearTimeout(retryTimer);
      retryTimer = 0;
      scheduleInitialRefresh();

      pageObserver?.disconnect();
      pageObserver = new MutationObserver(scheduleHeaderRefresh);
      const observationRoot =
        document.querySelector<HTMLElement>('[data-app-shell-root="true"]') ??
        scrollRoot ??
        document.body;
      pageObserver.observe(observationRoot, {
        // Peer selection can be an attribute-only commit with no child changes.
        attributeFilter: ["data-app-scroll-root"],
        childList: true,
        subtree: true,
      });
    };

    attach();

    return () => {
      detachListeners();
      cancelInitialRefresh();
      pageObserver?.disconnect();
      if (refreshFrame !== null) {
        window.cancelAnimationFrame(refreshFrame);
      }
      window.clearTimeout(retryTimer);
      window.clearTimeout(rootWriteTimer);
      for (const element of consumers) {
        if (element.isConnected) writeCollapse(element, "0", "0px");
      }
      writeCollapse(document.documentElement, "0", "0px");
    };
  }, []);

  useEffect(() => {
    let cancelled = false;

    async function loadVaultAvailability() {
      if (!isAuthenticated || !userId) {
        setHasVault(null);
        return;
      }

      if (isVaultUnlocked) {
        setHasVault(true);
        return;
      }

      // The top app bar mounts on nearly every page, so read the shared
      // vault-presence cache synchronously first to avoid a per-route refetch
      // while locked. Only hit the network on a cold cache.
      const cachedPresence = VaultService.peekVaultPresence(userId);
      if (cachedPresence !== null) {
        setHasVault(cachedPresence);
        return;
      }

      try {
        const exists = await VaultService.checkVault(userId);
        if (!cancelled) {
          setHasVault(exists);
        }
      } catch (error) {
        console.warn(
          "[TopAppBar] Failed to resolve vault availability:",
          error,
        );
        if (!cancelled) {
          setHasVault(null);
        }
      }
    }

    void loadVaultAvailability();

    return () => {
      cancelled = true;
    };
  }, [isAuthenticated, isVaultUnlocked, userId]);

  // A nested route's trail is never replaced by the scroll-collapsed chip; the
  // chip only fills a bar with no trail. See resolveTopShellTitleSlot.
  const titleSlot = useMemo(
    () =>
      resolveTopShellTitleSlot(
        topShellBreadcrumb,
        getTopBarTitle(normalizedPathname, primaryHeaderOutOfView),
      ),
    [normalizedPathname, primaryHeaderOutOfView, topShellBreadcrumb],
  );
  const centerTitle = titleSlot.kind === "title" ? titleSlot.title : null;
  const breadcrumbTrailItems = titleSlot.kind === "trail" ? titleSlot.items : [];
  const hasBreadcrumbTrail = titleSlot.kind === "trail";
  const canShowPersonaSwitcher = useMemo(
    () => isPersonaSwitchTopBarRoute(normalizedPathname),
    [normalizedPathname],
  );
  // Public legal Back carries only the current page's return action. An
  // unresolved or half-bound account cannot acquire an anonymous control.
  const publicLegalBack = authLoading === false && sessionVerificationRequired === false &&
    user === null && userId === null && (normalizedPathname === ROUTES.TERMS || normalizedPathname === ROUTES.PRIVACY);
  const showVaultUnlockAction =
    isAuthenticated && hasVault === true && !isVaultUnlocked &&
    normalizedPathname !== ROUTES.CALENDAR && normalizedPathname !== ROUTES.ONE_SETUP_CALENDAR;
  const showOneHomeBrand =
    model.mode !== "hidden" && model.brand === "one" && !showOnboardingActions;
  const showBackArrow = showsTopShellBackArrow(normalizedPathname, topShellBreadcrumb);
  const tabRootWithoutBack =
    Boolean(topShellBreadcrumb && !topShellBreadcrumb.hideBack) && !showBackArrow && !showOneHomeBrand;
  const handleTopShellBack = useCallback(() => {
    navigateTopShellBack({
      pathname: normalizedPathname,
      searchParams,
      breadcrumb: topShellBreadcrumb,
      motion: "slide",
      navigate: (action) => {
        requestInternalAppNavigation({
          href: action.href,
          replace: action.mode === "replace",
          scroll: false,
          source: "back",
          transitionMode: action.transitionMode,
          feedback: "light",
        });
      },
    });
  }, [normalizedPathname, searchParams, topShellBreadcrumb]);

  const [switchingPersona, setSwitchingPersona] = useState<Persona | null>(
    null,
  );

  const openPersonaRoute = useCallback((href: string) => {
    requestInternalAppNavigation({
      href,
      scroll: true,
      source: "tap",
      feedback: "selection",
    });
  }, []);

  const handlePersonaSelect = useCallback(
    async (target: Persona) => {
      const nextRoute = routeForPersona({
        persona: target,
        lastKaiPath,
        lastRiaPath,
        riaEntryRoute,
      });
      const nextPathname = nextRoute.split("?")[0] || nextRoute;
      const trackRiaExistingSessionEntry = () => {
        const entrySurface = resolveGrowthEntrySurface(nextPathname);
        trackGrowthFunnelStepCompleted({
          journey: "ria",
          step: "entered",
          entrySurface,
          authMethod: "existing_session",
          dedupeKey: "growth:ria:entered:persona_switch",
          dedupeWindowMs: 5_000,
        });
        trackGrowthFunnelStepCompleted({
          journey: "ria",
          step: "auth_completed",
          entrySurface,
          authMethod: "existing_session",
          dedupeKey: "growth:ria:auth_completed:persona_switch",
          dedupeWindowMs: 5_000,
        });
      };

      if (target === activePersona) {
        if (pathname === ROUTES.RIA_ONBOARDING && target === "investor") {
          openPersonaRoute(nextRoute);
        }
        return;
      }

      if (target === "ria" && riaCapability !== "switch") {
        setSwitchingPersona(target);
        trackRiaExistingSessionEntry();
        openPersonaRoute(nextRoute);
        return;
      }

      setSwitchingPersona(target);
      try {
        await switchPersona(target);
        trackEvent("persona_switched", {
          action: target,
          result: "success",
        });
        if (target === "ria") {
          trackRiaExistingSessionEntry();
        }
        openPersonaRoute(nextRoute);
      } catch (error) {
        console.error("[TopAppBar] Failed to switch persona:", error);
        trackEvent("persona_switched", {
          action: target,
          result: "error",
        });
        toast.error("Couldn't switch roles right now. Please retry.");
      } finally {
        setSwitchingPersona(null);
      }
    },
    [
      activePersona,
      lastKaiPath,
      lastRiaPath,
      openPersonaRoute,
      pathname,
      riaCapability,
      riaEntryRoute,
      switchPersona,
    ],
  );

  const activeExtensionWidth = useActiveTopBarRouteExtensionWidth();
  const resolvedFrameMaxWidth = resolveTopShellFrameMaxWidth({
    extensionWidth: activeExtensionWidth,
    breadcrumbWidth: topShellBreadcrumb?.width,
    pathname: normalizedPathname,
  });

  const nativeRegionRef = useRef<HTMLDivElement>(null);
  useNativePresentationRegions(nativeRegionRef, !hideChrome);
  if (hideChrome) return null;

  const plainTopTitle = hasPlainTopTitle(normalizedPathname);

  return (
    <div
      data-app-top-bar
      data-plain-top-title={plainTopTitle || undefined}
      ref={nativeRegionRef}
      data-ui-role="top-navigation"
      data-top-app-bar-tabs-only={tabsOnlyChrome || undefined}
      data-ambient-chrome-ignore
      className={cn(
        "ambient-chrome-top-foreground fixed inset-x-0 top-0 pointer-events-none",
        // While the vault unlock gate is showing, ride ABOVE the dialog overlay
        // scrim (z-[499]) so the top navbar stays sharp instead of being blurred
        // by the vault backdrop. Otherwise keep the normal top-chrome layer.
        showVaultUnlockAction ? "z-[505]" : "z-50",
        className,
      )}
    >
      <div
        data-testid="app-top-shell-layout"
        className="pointer-events-none relative w-full overflow-visible"
        style={{
          minHeight: tabsOnlyChrome
            ? "calc(var(--top-inset) + var(--top-tabs-h))"
            : "var(--top-shell-reserved-height)",
        }}
      >
        <div
          aria-hidden
          data-testid="top-app-shell-mask-frame"
          className="pointer-events-none absolute inset-x-0 top-0 overflow-visible"
          style={{
            height:
              model.mode === "bar" || model.mode === "bar-with-tabs"
                ? "var(--top-shell-mask-visible-height)"
                : "var(--top-shell-visual-height)",
          }}
        >
          <AmbientChromeMask
            edge="top"
            className={cn(
              "h-full w-full",
              model.mode === "bar-with-tabs" &&
                "ambient-chrome-mask--top-with-tabs",
            )}
          />
        </div>

        <div
          className={cn(
            APP_SHELL_FRAME_CLASSNAME,
            "app-top-shell-rail pointer-events-none relative w-full",
          )}
          style={{
            maxWidth: `var(--app-workspace-frame-max-width, ${resolvedFrameMaxWidth})`,
          }}
        >
          {showOneHomeBrand ? <OneAgentWake /> : null}
          <div
            data-testid="top-app-bar-header"
            className="pointer-events-none relative w-full shrink-0 overflow-hidden transform-gpu will-change-[max-height,opacity]"
            style={{
              // Clip only vertically for header collapse. `clip` (unlike `hidden`)
              // keeps the other axis visible without becoming a scroll
              // container; where `clip` is unsupported the overflow-hidden
              // class still applies.
              overflowX: "visible",
              overflowY: "clip",
              maxHeight: tabsOnlyChrome
                ? "0px"
                : "calc(var(--top-inset) + var(--top-systembar-row-gap) + var(--top-bar-h) - var(--top-chrome-collapse-px, 0px))",
              paddingTop: tabsOnlyChrome
                ? "0px"
                : "calc(var(--top-inset) + var(--top-systembar-row-gap))",
              opacity: tabsOnlyChrome
                ? 0
                : "calc(1 - var(--top-chrome-progress, 0))",
              transform: tabsOnlyChrome
                ? "translate3d(0, -0.5rem, 0)"
                : "translate3d(0, 0, 0)",
            }}
          >
            <div
              data-testid="top-app-bar-row"
              className="pointer-events-none relative h-[var(--top-bar-h)] w-full shrink-0"
            >
              <div
                data-testid="top-app-bar-breadcrumb-row"
                className="pointer-events-none flex h-full w-full items-center gap-3 sm:gap-4 lg:grid lg:grid-cols-[minmax(0,1fr)_minmax(0,auto)_minmax(0,1fr)]"
              >
                {tabRootWithoutBack ? null : <div
                  data-testid="top-app-bar-nav-slot"
                  className="pointer-events-none flex h-full shrink-0 items-center justify-start lg:col-start-1 lg:row-start-1"
                  style={{
                    // Breadcrumbs sit beside the back control or logo.
                    width: hasBreadcrumbTrail || pathname === ROUTES.ONE_HOME
                      ? "auto"
                      : "var(--top-bar-side-w)",
                  }}
                >
                  {showBackArrow ? (
                    // Keep the entire target inside the authored reading frame.
                    <NativeShellBack
                      label={topShellBreadcrumb?.backLabel ?? "Go back"}
                      onBack={handleTopShellBack}
                      owner={publicLegalBack ? `legal:${normalizedPathname}` : userId ? `account:${userId}` : null}
                      context={`${normalizedPathname}?${searchParams.toString()}`}
                      eligible={publicLegalBack || (isAuthenticated && isVaultUnlocked && !showVaultUnlockAction)}
                    />
                  ) : showOneHomeBrand ? (
                    <div
                      data-testid="top-app-bar-one-brand"
                      aria-label="One."
                      className="top-shell-ambient-ink pointer-events-none flex h-11 min-w-[92px] items-center justify-start gap-2 overflow-visible text-current"
                    >
                      <HushhMark
                        aria-hidden
                        className="h-7 w-7 items-center justify-center overflow-visible"
                        imageClassName="!h-[23px] !w-[23px]"
                      />
                      <span
                        aria-hidden
                        className="whitespace-nowrap text-one-title font-semibold leading-none tracking-[-0.035em] text-current"
                      >
                        One
                        <span
                          className="text-transparent"
                          style={{
                            backgroundImage:
                              "linear-gradient(120deg, var(--app-accent-hero-from), var(--app-accent-hero-mid), var(--app-accent-hero-to))",
                            backgroundClip: "text",
                            WebkitBackgroundClip: "text",
                          }}
                        >
                          .
                        </span>
                      </span>
                    </div>
                  ) : (
                    <div className="h-10 w-10" aria-hidden />
                  )}
                </div>}

                {/* Shrink the title/status before it can collide with account actions. */}
                <div
                  className={cn(
                    "pointer-events-none flex min-w-0 flex-1 items-center lg:col-start-2 lg:row-start-1",
                    showOnboardingActions || hasBreadcrumbTrail || pathname === ROUTES.ONE_HOME
                      ? "justify-start"
                      : "justify-center",
                  )}
                >
                  {model.mode === "bar-with-tabs" && model.tabs.id === "public" ? null : hasBreadcrumbTrail ? (
                    <TopShellBreadcrumbTrail items={breadcrumbTrailItems} />
                  ) : centerTitle ? (
                    centerTitle.interactive && canShowPersonaSwitcher ? (
                      <div className="pointer-events-auto inline-flex min-w-0 max-w-full items-center justify-center">
                        <DropdownMenu>
                          <DropdownMenuTrigger asChild>
                            <ShellActionSurface
                              variant="pill"
                              className="text-base"
                              data-tour-id="nav-role-switch"
                              data-testid="top-app-bar-title"
                        data-top-bar-heading=""
                              aria-label="Switch role"
                            >
                              <Icon
                                icon={
                                  switchingPersona
                                    ? Loader2
                                    : roleSwitcherIcon(activePersona)
                                }
                                size="sm"
                                className={cn(
                                  "shrink-0 text-current",
                                  switchingPersona ? "animate-spin" : "",
                                )}
                              />
                              <span className="truncate">
                                {switchingPersona
                                  ? `Switching to ${switchingPersona === "ria" ? "Advisor" : "Investor"}`
                                  : roleSwitcherLabel(activePersona)}
                              </span>
                              {!switchingPersona && (
                                <span
                                  className={cn(
                                    "h-1.5 w-1.5 shrink-0 rounded-full",
                                    activePersona === "ria"
                                      ? "bg-amber-500"
                                      : "bg-emerald-500",
                                  )}
                                  aria-label={`Active role: ${activePersona === "ria" ? "Advisor" : "Investor"}`}
                                />
                              )}
                              <ChevronDown className="h-4 w-4 shrink-0 text-current/70 transition-colors group-hover:text-current" />
                            </ShellActionSurface>
                          </DropdownMenuTrigger>
                          <DropdownMenuContent
                            align="center"
                            className="min-w-[200px]"
                          >
                            <DropdownMenuItem
                              onClick={() =>
                                void handlePersonaSelect("investor")
                              }
                              disabled={switchingPersona !== null}
                              className="group"
                            >
                              <div className="relative z-10 flex min-w-0 items-center gap-2 text-current">
                                <UserRound className="h-4 w-4 text-current" />
                                <span>Investor</span>
                              </div>
                              {activePersona === "investor" ? (
                                <Check className="ml-auto h-4 w-4 text-current" />
                              ) : null}
                            </DropdownMenuItem>
                            <DropdownMenuItem
                              onClick={() => void handlePersonaSelect("ria")}
                              disabled={switchingPersona !== null}
                              className="group"
                            >
                              <div className="relative z-10 flex min-w-0 items-center gap-2 text-current">
                                <BriefcaseBusiness className="h-4 w-4 text-current" />
                                <span>
                                  {riaCapability === "switch"
                                    ? "Advisor"
                                    : "Set up Advisor"}
                                </span>
                              </div>
                              {switchingPersona === "ria" ? (
                                <Loader2
                                  className="ml-auto h-4 w-4 animate-spin text-current"
                                  aria-hidden="true"
                                />
                              ) : activePersona === "ria" ? (
                                <Check className="ml-auto h-4 w-4 text-current" />
                              ) : null}
                            </DropdownMenuItem>
                          </DropdownMenuContent>
                        </DropdownMenu>
                      </div>
                    ) : (
                      <div
                        data-testid="top-app-bar-title"
                        data-top-bar-heading=""
                        className={cn(
                          TOP_SHELL_TITLE_PILL_CLASSNAME,
                          "top-shell-ambient-ink",
                          "pointer-events-auto",
                        )}
                      >
                        {centerTitle.icon ? (
                          <Icon
                            icon={centerTitle.icon}
                            size="sm"
                            className="shrink-0 text-current"
                          />
                        ) : null}
                        <span className="truncate">{centerTitle.label}</span>
                      </div>
                    )
                  ) : null}
                </div>

                <div
                  className="pointer-events-none flex h-full shrink-0 items-center justify-end lg:col-start-3 lg:row-start-1"
                  style={{ minWidth: "var(--top-bar-side-w)" }}
                >
                  <div
                    data-testid="top-app-bar-actions"
                    className={cn(
                      "pointer-events-auto flex flex-nowrap items-center justify-end",
                      "gap-1.5 sm:gap-2",
                    )}
                  >
                    {!isAuthenticated ? null : showOnboardingActions ? (
                      <OnboardingRouteActions key={userId ?? "signed-out"} />
                    ) : (
                      <>
                        {/* Feed owns a sticky top search bar inline above the rolling list (26.12.2). */}
                        {showVaultUnlockAction ? (
                          <ShellActionSurface
                            variant="icon"
                            aria-label="Unlock vault"
                            onClick={() => setVaultUnlockOpen(true)}
                          >
                            <AccentedKeyIcon size={20} className="h-5 w-5" />
                          </ShellActionSurface>
                        ) : null}

                        <TopBarRouteAccessoryHost />
                        <OpenProfileAction avatarUrl={effectiveAvatarUrl} displayName={user?.displayName} />
                      </>
                    )}
                  </div>
                </div>
              </div>
            </div>
          </div>
        </div>

        <div
          data-top-shell-frame-width={
            activeExtensionWidth ??
            topShellBreadcrumb?.width ??
            (normalizedPathname === ROUTES.ONE_HOME ? "reading" : "default")
          }
          className={cn(
            APP_SHELL_FRAME_CLASSNAME,
            "app-top-shell-frame pointer-events-none relative flex w-full flex-col",
          )}
          style={{
            maxWidth: `var(--app-workspace-frame-max-width, ${resolvedFrameMaxWidth})`,
          }}
        >
          {model.mode === "bar-with-tabs" ? (
            <div
              data-testid="top-app-bar-tabs"
              className="pointer-events-auto relative w-full shrink-0"
              style={{
                height: tabsOnlyChrome
                  ? "calc(var(--top-inset) + var(--top-tabs-h))"
                  : "var(--top-tabs-h)",
                paddingTop: tabsOnlyChrome ? "var(--top-inset)" : "0px",
              }}
            >
              <TopShellTabs tabSet={model.tabs} />
            </div>
          ) : null}
          <TopBarRouteExtensionHost />
        </div>
      </div>
      <span
        role="status"
        aria-live="polite"
        aria-atomic="true"
        className="sr-only"
      >
        {switchingPersona
          ? `Switching to ${switchingPersona === "ria" ? "Advisor" : "Investor"}`
          : ""}
      </span>
      {user && hasVault === true ? (
        <VaultUnlockDialog
          user={user}
          open={vaultUnlockOpen}
          onOpenChange={setVaultUnlockOpen}
          title="Unlock vault"
          description="Unlock your vault to use secure memory and background activity."
          onSuccess={() => {
            setVaultUnlockOpen(false);
            setHasVault(true);
          }}
        />
      ) : null}
    </div>
  );
});
